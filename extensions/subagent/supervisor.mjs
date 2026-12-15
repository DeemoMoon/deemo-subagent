/**
 * Local Subagent Supervisor for one Pi agent directory.
 *
 * Spawned on demand by the extension, listens on an OS-local Unix socket, and
 * executes each Task Run with a real Pi RPC child process and persistent Pi
 * session. Plain ESM so it can be launched by any supported Node runtime
 * without needing Pi's extension loader.
 *
 * Ticket 02 adds Supervisor-owned persistent Task/Task Run state, Task Scope
 * isolation (Pi agent directory + workspace identity), cross-parent-session
 * start/status/await/list, source-session audit entries, and non-cancelling
 * await timeouts. Ticket 04 adds pause/resume/cancel/timeout lifecycle:
 * suspended runs release the Executor after confirmed session save, resume
 * reopens the same session and Run Workspace, cancellation terminates the
 * process group after a grace period, and terminal states cannot resume.
 */

import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { BUILTIN_ROLES, collectRequestedCapabilities, listRegistry, resolveProviderSelection } from "./capabilities.mjs";

const PROTOCOL_VERSION = 1;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_CONTROL_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;
const CANCEL_GRACE_MS = 5_000;
const APPROVAL_TTL_MS = 5 * 60 * 1000;
const RESUME_PROMPT = "Continue the paused task from where it stopped.";

function cancelGraceMs() {
	const raw = Number(process.env.PI_SUBAGENT_CANCEL_GRACE_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : CANCEL_GRACE_MS;
}

function defaultRunTimeoutMs() {
	const raw = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : RPC_RUN_TIMEOUT_MS;
}

function approvalTtlMs() {
	const raw = Number(process.env.PI_SUBAGENT_APPROVAL_TTL_MS ?? process.env.PI_SUBAGENT_APPROVAL_TTL);
	return Number.isFinite(raw) && raw > 0 ? raw : APPROVAL_TTL_MS;
}

function canonicalJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function digestValue(value) {
	return crypto.createHash("sha256").update(canonicalJson(value)).digest("hex");
}

const TERMINAL_STATUSES = new Set([
	"completed",
	"complete-with-limitations",
	"blocked",
	"failed",
	"cancelled",
	"timed-out",
	"orphaned",
]);

function parseArgs(argv) {
	let agentDir = process.env.PI_CODING_AGENT_DIR;
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--agent-dir" && argv[i + 1]) {
			agentDir = argv[i + 1];
			i++;
		}
	}
	if (!agentDir) throw new Error("Supervisor requires --agent-dir or PI_CODING_AGENT_DIR");
	return { agentDir: path.resolve(agentDir) };
}

const { agentDir } = parseArgs(process.argv.slice(2));
const stateDir = path.join(agentDir, "subagent-supervisor");
const socketPath = path.join(stateDir, "supervisor.sock");
const pidFile = path.join(stateDir, "supervisor.pid");
const scopesRoot = path.join(stateDir, "scopes");
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
try {
	fs.chmodSync(stateDir, 0o700);
} catch {
	/* best effort */
}

// taskId -> runtime { taskId, scope, dir, record, waiters }
const tasksById = new Map();
const activeTaskIds = new Set();

let idleTimer;
function touchIdle() {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = undefined;
	if (activeTaskIds.size > 0) return;
	idleTimer = setTimeout(() => {
		if (activeTaskIds.size > 0) {
			touchIdle();
			return;
		}
		shutdown();
	}, IDLE_TIMEOUT_MS);
	idleTimer.unref();
}

function createLineAssembler(onLine) {
	let buffer = "";
	return {
		push(data) {
			const lines = data.split("\n");
			lines[0] = buffer + lines[0];
			buffer = lines.pop() ?? "";
			for (const rawLine of lines) {
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				onLine(line);
			}
		},
		pending() {
			return buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
		},
	};
}

function getPiInvocation(args) {
	if (process.env.PI_SUBAGENT_PI_BIN) {
		return { command: process.env.PI_SUBAGENT_PI_BIN, args };
	}
	if (process.env.PI_SUBAGENT_PI_ENTRY) {
		const runtime =
			process.env.PI_SUBAGENT_NODE_BIN ||
			(/^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase()) ? process.execPath : "node");
		return { command: runtime, args: [process.env.PI_SUBAGENT_PI_ENTRY, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

function nowIso() {
	return new Date().toISOString();
}

function normalizeSession(value) {
	return typeof value === "string" && value.trim() ? value.trim() : "unknown";
}

function resolveWorkspaceIdentity(cwd) {
	const absolute = path.resolve(typeof cwd === "string" && cwd ? cwd : process.cwd());
	try {
		return fs.realpathSync(absolute);
	} catch {
		return absolute;
	}
}

function makeScope(cwd) {
	const workspaceIdentity = resolveWorkspaceIdentity(cwd);
	const key = crypto.createHash("sha256").update(workspaceIdentity).digest("hex").slice(0, 32);
	return { agentDir, workspaceIdentity, key };
}

function scopeDir(scope) {
	return path.join(scopesRoot, scope.key);
}

function taskDir(scope, taskId) {
	return path.join(scopeDir(scope), "tasks", taskId);
}

function isValidTaskId(taskId) {
	return typeof taskId === "string" && /^[A-Za-z0-9._-]+$/.test(taskId) && !taskId.includes("..");
}

function makeCard({
	taskId,
	runId,
	status,
	role,
	model,
	provider,
	providerDescriptor,
	providerSelection,
	bundle,
	capabilities,
	candidates,
	requestedProvider,
	sideEffect,
	approval,
	cleanup,
	workspace,
	output,
	candidateCommit,
	reviewedCommit,
	review,
	validation,
	limitations,
	nextActions,
	reason,
	sourceSession,
	createdAt,
	updatedAt,
}) {
	const timestamp = nowIso();
	const result = {
		output: output ?? "",
		references: workspace.sessionFile ? [workspace.sessionFile] : [],
		...(candidateCommit ? { candidateCommit } : {}),
		...(reviewedCommit ? { reviewedCommit } : {}),
		...(review ? { review } : {}),
	};
	return {
		taskId,
		runId,
		status,
		role,
		...(model ? { model } : {}),
		...(provider ? { provider } : {}),
		...(providerDescriptor ? { providerDescriptor } : {}),
		...(providerSelection ? { providerSelection } : {}),
		...(bundle ? { bundle } : {}),
		...(capabilities ? { capabilities } : {}),
		...(candidates ? { candidates } : {}),
		...(requestedProvider ? { requestedProvider } : {}),
		...(candidateCommit ? { candidateCommit } : {}),
		...(reviewedCommit ? { reviewedCommit } : {}),
		...(review ? { review } : {}),
		...(sideEffect ? { sideEffect } : {}),
		...(approval ? { approval: { ...approval } } : {}),
		...(cleanup
			? {
					cleanup: {
						...cleanup,
						...(Array.isArray(cleanup.removed) ? { removed: [...cleanup.removed] } : {}),
						...(Array.isArray(cleanup.kept) ? { kept: [...cleanup.kept] } : {}),
					},
				}
			: {}),
		workspace,
		result,
		validation: validation ?? { validator: "minimal-read-only-v1", passed: false, evidence: [] },
		limitations: limitations ?? [],
		nextActions: nextActions ?? [],
		...(reason ? { reason } : {}),
		...(sourceSession ? { sourceSession } : {}),
		createdAt: createdAt ?? timestamp,
		updatedAt: updatedAt ?? timestamp,
	};
}

const CODE_ROLES = new Set(["scout", "planner", "reviewer", "implementer"]);

function gitCommandEnv() {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	// Git hooks export GIT_DIR/GIT_INDEX_FILE/GIT_WORK_TREE for the outer
	// repository. Run Workspace commands must always target the explicit cwd,
	// never an inherited hook repository.
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") {
			delete env[key];
		}
	}
	return env;
}

function runGit(cwd, args, options = {}) {
	try {
		const stdout = execFileSync("git", ["-C", cwd, ...args], {
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 16 * 1024 * 1024,
			env: gitCommandEnv(),
		}).trim();
		return { ok: true, stdout };
	} catch (error) {
		const stdout = error?.stdout ? String(error.stdout).trim() : "";
		const stderr = error?.stderr ? String(error.stderr).trim() : "";
		if (options.allowFailure) return { ok: false, stdout, stderr };
		const detail = stderr || stdout || (error instanceof Error ? error.message : String(error));
		throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${detail}`);
	}
}

function hasGitMarker(cwd) {
	let current = path.resolve(cwd);
	while (true) {
		if (fs.existsSync(path.join(current, ".git"))) return true;
		const parent = path.dirname(current);
		if (parent === current) return false;
		current = parent;
	}
}

function detectGitWorkspace(cwd) {
	if (!hasGitMarker(cwd)) return undefined;
	const top = runGit(cwd, ["rev-parse", "--show-toplevel"], { allowFailure: true });
	if (!top.ok || !top.stdout) return undefined;
	const repositoryRoot = top.stdout;
	const head = runGit(repositoryRoot, ["rev-parse", "HEAD"], { allowFailure: true });
	if (!head.ok || !head.stdout) {
		return { repositoryRoot, baseCommit: undefined, baseBranch: undefined, dirty: false, statusEntries: [] };
	}
	const branch = runGit(repositoryRoot, ["symbolic-ref", "--short", "-q", "HEAD"], { allowFailure: true });
	const status = runGit(repositoryRoot, ["status", "--porcelain"], { allowFailure: true });
	const statusEntries = status.stdout ? status.stdout.split("\n").filter(Boolean) : [];
	return {
		repositoryRoot,
		baseCommit: head.stdout,
		baseBranch: branch.ok && branch.stdout ? branch.stdout : undefined,
		dirty: statusEntries.length > 0,
		statusEntries,
	};
}

function baseStateFromGit(gitInfo) {
	return {
		kind: "git",
		commit: gitInfo.baseCommit,
		branch: gitInfo.baseBranch ?? null,
		repositoryRoot: gitInfo.repositoryRoot,
		dirty: Boolean(gitInfo.dirty),
		workspaceState: {
			dirty: Boolean(gitInfo.dirty),
			entries: [...(gitInfo.statusEntries ?? [])],
		},
		capturedAt: nowIso(),
	};
}

function createGitRunWorkspace({ runtimeDir, runId, roleStrategy, startCommit, baseState, branchPrefix }) {
	const worktreePath = path.join(runtimeDir, "workspace");
	fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(runtimeDir, 0o700);
	} catch {
		/* best effort */
	}
	const branch = `subagent/${branchPrefix}-${runId}`;
	runGit(baseState.repositoryRoot, ["worktree", "add", "-b", branch, worktreePath, startCommit]);
	return {
		strategy: roleStrategy ?? "isolated-write",
		cwd: worktreePath,
		isolation: "git-worktree",
		worktree: worktreePath,
		branch,
		repositoryRoot: baseState.repositoryRoot,
		baseState,
		...(startCommit !== baseState.commit ? { startCommit } : {}),
	};
}

function buildReviewScope(repositoryRoot, baseCommit, commitSha) {
	const names = runGit(repositoryRoot, ["diff", "--name-status", baseCommit, commitSha]);
	const changedFiles = names.stdout
		? names.stdout
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const parts = line.split("\t");
					return { status: parts[0], path: parts.slice(1).join("\t") };
				})
		: [];
	let diffBuffer;
	try {
		diffBuffer = execFileSync("git", ["-C", repositoryRoot, "diff", "--binary", baseCommit, commitSha], {
			encoding: "buffer",
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: 64 * 1024 * 1024,
			env: gitCommandEnv(),
		});
	} catch {
		diffBuffer = Buffer.alloc(0);
	}
	const diffDigest = crypto.createHash("sha256").update(diffBuffer).digest("hex");
	const diffStat = runGit(repositoryRoot, ["diff", "--stat", baseCommit, commitSha], { allowFailure: true }).stdout;
	return { baseCommit, commit: commitSha, changedFiles, diffDigest, diffStat };
}

function createCandidateCommit(worktreePath, { taskId, runId, branch, baseCommit, repositoryRoot }) {
	const status = runGit(worktreePath, ["status", "--porcelain"]);
	const headBefore = runGit(worktreePath, ["rev-parse", "HEAD"]).stdout;
	if (!status.stdout) {
		if (!headBefore || headBefore === baseCommit) return undefined;
		const tree = runGit(worktreePath, ["rev-parse", `${headBefore}^{tree}`]).stdout;
		return {
			sha: headBefore,
			commitSha: headBefore,
			commitId: headBefore,
			tree,
			status: "candidate",
			taskId,
			runId,
			branch,
			baseCommit,
			repositoryRoot,
		};
	}
	runGit(worktreePath, ["add", "-A"]);
	const message = `subagent implementer ${taskId}: candidate commit`;
	runGit(worktreePath, [
		"-c",
		"user.name=Pi Subagent",
		"-c",
		"user.email=pi-subagent@local",
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		message,
	]);
	const sha = runGit(worktreePath, ["rev-parse", "HEAD"]).stdout;
	const tree = runGit(worktreePath, ["rev-parse", `${sha}^{tree}`]).stdout;
	return {
		sha,
		commitSha: sha,
		commitId: sha,
		tree,
		status: "candidate",
		taskId,
		runId,
		branch,
		baseCommit,
		repositoryRoot,
	};
}

function classifyReviewConclusion(text) {
	const value = text ?? "";
	const explicit = value.match(
		/REVIEW\s*:\s*(APPROVED?|LGTM|PASS(?:ED)?|REJECT(?:ED)?|CHANGES[_\s-]*REQUESTED|REQUEST[_\s-]*CHANGES|FAIL(?:ED)?|BLOCKED)/i,
	);
	if (explicit) {
		return /^(?:APPROVED?|LGTM|PASS(?:ED)?)$/i.test(explicit[1]) ? "approved" : "rejected";
	}
	const rejection =
		/(?:\bREJECT(?:ED)?\b|\bCHANGES[_\s-]*REQUESTED\b|\bREQUEST[_\s-]*CHANGES\b|\bNOT\s+APPROVED?\b|不通过|拒绝|需修改)/i;
	if (rejection.test(value)) return "rejected";
	return "approved";
}

function buildReviewPrompt(task, reviewContext) {
	const candidate = reviewContext.candidateCommit;
	const firstFile = reviewContext.reviewScope.changedFiles[0]?.path ?? "feature.txt";
	const files = reviewContext.reviewScope.changedFiles.map((entry) => `${entry.status}:${entry.path}`).join(", ");
	const lines = [
		task && task.trim() ? task.trim() : "Review the candidate commit against its Base State and report a conclusion.",
		"",
		"## Explicit Review Binding",
		`REVIEW_TARGET_COMMIT: ${candidate.sha}`,
		`REVIEW_BASE_COMMIT: ${reviewContext.baseState?.commit ?? candidate.baseCommit}`,
		`REVIEW_TARGET_TASK_ID: ${reviewContext.targetTaskId}`,
		`REVIEW_TARGET_RUN_ID: ${reviewContext.targetRunId}`,
		`REVIEW_CANDIDATE_BRANCH: ${candidate.branch}`,
		`REVIEW_FILE: ${firstFile}`,
		`REVIEW_SCOPE_FILES: ${files || "(none)"}`,
		`REVIEW_SCOPE_DIFF_DIGEST: ${reviewContext.reviewScope.diffDigest}`,
		...(reviewContext.requestedScope ? [`REVIEW_REQUESTED_SCOPE: ${reviewContext.requestedScope}`] : []),
		"You are an independent reviewer in a separate Task Run and Executor. Do not modify files.",
		"Review only this exact commit identity and scope, then state REVIEW: APPROVED or REVIEW: REJECTED with verification evidence.",
	];
	return lines.join("\n");
}

function persistRecord(runtime) {
	const dir = runtime.dir;
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {
		/* best effort */
	}
	const file = path.join(dir, "task.json");
	const tmp = path.join(
		dir,
		`.task-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
	);
	fs.writeFileSync(tmp, JSON.stringify(runtime.record, null, 2), { encoding: "utf-8", mode: 0o600 });
	try {
		fs.chmodSync(tmp, 0o600);
	} catch {
		/* best effort */
	}
	fs.renameSync(tmp, file);
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		/* best effort */
	}
}

function makeRuntime(scope, taskId, dir, record) {
	return {
		taskId,
		scope,
		dir,
		record,
		waiters: new Set(),
		controlRequested: null,
		controlWaiters: new Set(),
		executor: undefined,
		runPromise: undefined,
	};
}

function registerRuntime(scope, taskId, record) {
	const dir = taskDir(scope, taskId);
	const runtime = makeRuntime(scope, taskId, dir, record);
	tasksById.set(taskId, runtime);
	persistRecord(runtime);
	return runtime;
}

function loadRuntime(scope, taskId) {
	if (!isValidTaskId(taskId)) return undefined;
	const existing = tasksById.get(taskId);
	if (existing) return existing.scope.key === scope.key ? existing : undefined;

	const dir = taskDir(scope, taskId);
	const file = path.join(dir, "task.json");
	if (!fs.existsSync(file)) return undefined;
	let parsed;
	try {
		parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object") return undefined;
	const record = {
		version: parsed.version ?? 1,
		scope: {
			agentDir: parsed.scope?.agentDir ?? scope.agentDir,
			workspaceIdentity: parsed.scope?.workspaceIdentity ?? scope.workspaceIdentity,
		},
		input: parsed.input ?? {},
		card: parsed.card ?? {},
		audit: Array.isArray(parsed.audit) ? parsed.audit : [],
		approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
		generation: Number.isInteger(parsed.generation) ? parsed.generation : 0,
		...(parsed.previousStatus ? { previousStatus: parsed.previousStatus } : {}),
		...(parsed.cleanup ? { cleanup: parsed.cleanup } : {}),
	};
	const runtime = makeRuntime(scope, taskId, dir, record);
	tasksById.set(taskId, runtime);
	return runtime;
}

function loadScopeRuntimes(scope) {
	const tasksDir = path.join(scopeDir(scope), "tasks");
	if (!fs.existsSync(tasksDir)) return [];
	let entries = [];
	try {
		entries = fs.readdirSync(tasksDir, { withFileTypes: true });
	} catch {
		return [];
	}
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		if (tasksById.has(entry.name)) continue;
		loadRuntime(scope, entry.name);
	}
	const runtimes = [];
	for (const runtime of tasksById.values()) {
		if (runtime.scope.key === scope.key) runtimes.push(runtime);
	}
	return runtimes.sort((a, b) => {
		const at = String(a.record.card?.createdAt ?? "");
		const bt = String(b.record.card?.createdAt ?? "");
		if (at !== bt) return at < bt ? -1 : 1;
		return a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0;
	});
}

function cardView(runtime, extra = {}) {
	const card = runtime.record.card;
	return {
		...card,
		...(card.approval ? { approval: { ...card.approval } } : {}),
		...(card.cleanup
			? {
					cleanup: {
						...card.cleanup,
						...(Array.isArray(card.cleanup.removed) ? { removed: [...card.cleanup.removed] } : {}),
						...(Array.isArray(card.cleanup.kept) ? { kept: [...card.cleanup.kept] } : {}),
					},
				}
			: {}),
		workspace: { ...(card.workspace ?? {}) },
		result: {
			...(card.result ?? {}),
			references: [...(card.result?.references ?? [])],
		},
		validation: {
			...(card.validation ?? {}),
			evidence: [...(card.validation?.evidence ?? [])],
		},
		limitations: [...(card.limitations ?? [])],
		nextActions: [...(card.nextActions ?? [])],
		audit: runtime.record.audit.map((entry) => ({ ...entry })),
		...extra,
	};
}

function publicApprovalView(approval) {
	const view = {
		requestId: approval.requestId,
		status: approval.status,
		sideEffect: approval.sideEffect,
		action: approval.action,
		target: approval.target,
		summary: approval.summary,
		impact: approval.impact,
		parametersDigest: approval.parametersDigest,
		requestedAt: approval.requestedAt,
		requestedBy: approval.requestedBy,
		expiresAt: approval.expiresAt,
	};
	for (const key of ["decidedAt", "decidedBy", "consumedAt", "consumed", "reason", "decision"]) {
		if (approval[key] !== undefined) view[key] = approval[key];
	}
	return view;
}

function expireApproval(approval, nowMs = Date.now()) {
	if (approval.status !== "pending") return false;
	const expiresMs = Date.parse(approval.expiresAt ?? "");
	if (Number.isFinite(expiresMs) && expiresMs > nowMs) return false;
	approval.status = "expired";
	approval.decidedAt = nowIso();
	approval.reason = "Approval request expired before user confirmation";
	return true;
}

function invalidatePendingApprovals(runtime, status, reason, sourceSession) {
	const now = nowIso();
	let invalidated;
	for (const approval of runtime.record.approvals ?? []) {
		if (approval.status !== "pending") continue;
		approval.status = status;
		approval.decidedAt = now;
		approval.decidedBy = normalizeSession(sourceSession);
		approval.reason = reason;
		invalidated = approval;
	}
	if (invalidated && runtime.record.card?.approval?.requestId === invalidated.requestId) {
		runtime.record.card = {
			...runtime.record.card,
			approval: publicApprovalView(invalidated),
			updatedAt: now,
		};
	}
	return invalidated;
}

function createApprovalRequest(
	runtime,
	{ action, sideEffect, target, summary, impact, parameters, sourceSession, previousStatus },
) {
	const card = runtime.record.card;
	const now = nowIso();
	runtime.record.approvals = Array.isArray(runtime.record.approvals) ? runtime.record.approvals : [];
	const generation = runtime.record.generation ?? 0;
	const digest = digestValue(parameters);

	for (const approval of runtime.record.approvals) expireApproval(approval);

	let approval = [...runtime.record.approvals]
		.reverse()
		.find(
			(candidate) =>
				candidate.status === "pending" &&
				candidate.action === action &&
				candidate.sideEffect === sideEffect &&
				candidate.target === target &&
				candidate.parametersDigest === digest &&
				(candidate.generation ?? 0) === generation &&
				candidate.runId === card.runId,
		);

	let created = false;
	if (!approval) {
		for (const candidate of runtime.record.approvals) {
			if (candidate.status !== "pending") continue;
			candidate.status = "superseded";
			candidate.decidedAt = now;
			candidate.decidedBy = normalizeSession(sourceSession);
			candidate.reason = "Superseded by changed action parameters or target";
		}
		approval = {
			requestId: `appr-${crypto.randomUUID()}`,
			taskId: runtime.taskId,
			runId: card.runId,
			action,
			sideEffect,
			target,
			summary,
			impact,
			parameters: { ...parameters },
			parametersDigest: digest,
			requestedAt: now,
			requestedBy: normalizeSession(sourceSession),
			expiresAt: new Date(Date.now() + approvalTtlMs()).toISOString(),
			status: "pending",
			generation,
			previousStatus: previousStatus ?? (card.status === "awaiting-approval" ? runtime.record.previousStatus : card.status),
		};
		runtime.record.approvals.push(approval);
		created = true;
	}

	const effectivePrevious =
		approval.previousStatus ?? previousStatus ?? runtime.record.previousStatus ?? card.status;
	if (effectivePrevious && effectivePrevious !== "awaiting-approval") {
		runtime.record.previousStatus = effectivePrevious;
	} else if (card.status !== "awaiting-approval" && card.status) {
		runtime.record.previousStatus = card.status;
	}

	runtime.record.card = {
		...card,
		status: "awaiting-approval",
		sideEffect,
		approval: publicApprovalView(approval),
		reason:
			action === "cleanup"
				? "Awaiting user approval for controlled-delivery side effect: cleanup"
				: `Awaiting user approval for ${sideEffect} side effect: ${action}`,
		nextActions: [
			"Confirm or reject the pending approval in an active Pi UI; the action does not execute without user confirmation",
		],
		updatedAt: now,
	};
	persistRecord(runtime);
	if (created) auditAction(runtime, `approval-requested:${action}`, sourceSession);
	return approval;
}

function auditAction(runtime, action, sourceSession) {
	runtime.record.audit.push({
		action,
		sessionId: normalizeSession(sourceSession),
		timestamp: nowIso(),
	});
	persistRecord(runtime);
}

function notifyWaiters(runtime) {
	for (const waiter of [...runtime.waiters]) {
		try {
			waiter();
		} catch {
			/* waiter cleanup is best effort */
		}
	}
}

function waitForTerminal(runtime, timeoutMs) {
	if (TERMINAL_STATUSES.has(runtime.record.card.status)) {
		return Promise.resolve({ timedOut: false });
	}
	return new Promise((resolve) => {
		let timer;
		let settled = false;
		const finish = (timedOut) => {
			if (settled) return;
			settled = true;
			runtime.waiters.delete(waiter);
			if (timer) clearTimeout(timer);
			resolve({ timedOut });
		};
		const waiter = () => {
			if (TERMINAL_STATUSES.has(runtime.record.card.status)) finish(false);
		};
		runtime.waiters.add(waiter);
		if (typeof timeoutMs === "number") {
			timer = setTimeout(() => finish(true), timeoutMs);
		}
	});
}

function parseTimeoutMs(params) {
	const raw = params.timeoutMs ?? params.timeout;
	if (raw === undefined || raw === null) return undefined;
	const number = Number(raw);
	if (!Number.isFinite(number) || number < 0) return 0;
	return number;
}

function notFoundCard(scope, params, action) {
	const timestamp = nowIso();
	const taskId = typeof params.taskId === "string" && params.taskId ? params.taskId : "unassigned";
	const runId = typeof params.runId === "string" && params.runId ? params.runId : "unassigned";
	const reason = "Task not found in current Task Scope";
	return makeCard({
		taskId,
		runId,
		status: "blocked",
		role: typeof params.role === "string" ? params.role : "",
		workspace: { strategy: "read-only", cwd: scope.workspaceIdentity },
		validation: {
			validator: "task-scope-v1",
			passed: false,
			evidence: [`No Task Run available for ${action} in the current Task Scope`],
		},
		limitations: ["Task is not visible in the current Task Scope"],
		nextActions: ["Use list to inspect Task Runs visible in this Task Scope"],
		reason,
		sourceSession: normalizeSession(params.sourceSession),
		createdAt: timestamp,
		updatedAt: timestamp,
	});
}

function findRuntime(scope, params) {
	const taskId = typeof params.taskId === "string" ? params.taskId.trim() : "";
	const runId = typeof params.runId === "string" ? params.runId.trim() : "";
	if (taskId) {
		const runtime = loadRuntime(scope, taskId);
		if (!runtime) return undefined;
		if (runId && runtime.record.card.runId !== runId) return undefined;
		return runtime;
	}
	if (runId) {
		for (const runtime of loadScopeRuntimes(scope)) {
			if (runtime.record.card.runId === runId) return runtime;
		}
	}
	return undefined;
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function processGroupsEnabled() {
	return process.platform !== "win32";
}

function killProcessGroup(pid, signal, proc) {
	if (!pid) return false;
	if (processGroupsEnabled()) {
		try {
			process.kill(-pid, signal);
			return true;
		} catch (error) {
			if (error?.code === "ESRCH") return false;
		}
	}
	try {
		proc?.kill(signal);
		return true;
	} catch {
		return false;
	}
}

function isProcessGroupAlive(pid, proc) {
	if (!pid) return false;
	if (processGroupsEnabled()) {
		try {
			process.kill(-pid, 0);
			return true;
		} catch (error) {
			if (error?.code === "EPERM") return true;
			return false;
		}
	}
	return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

function findSessionFileInRunDir(runDir) {
	if (!fs.existsSync(runDir)) return undefined;
	const files = fs.readdirSync(runDir).filter((name) => name.endsWith(".jsonl"));
	if (files.length === 0) return undefined;
	return path.join(runDir, files[files.length - 1]);
}

function extractMessageText(message) {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text")
		.map((block) => block.text ?? "")
		.join("");
}

function createRpcExecutor({
	runAgentDir,
	cwd,
	model,
	thinkingLevel,
	roleProfile,
	provider,
	runDir,
	runId,
	existingSessionFile,
}) {
	const promptPath = path.join(runDir, "role-prompt.md");
	let promptText = roleProfile.systemPrompt;
	const explicitResources = [];
	for (const resource of provider?.inputResources ?? []) {
		if (!resource || typeof resource !== "object" || !resource.path) continue;
		try {
			const content = fs.readFileSync(resource.path, "utf-8");
			explicitResources.push(
				`### ${resource.label ?? resource.type ?? "resource"} (${resource.path})\n${content}`,
			);
		} catch {
			/* declared resource probe should have caught this */
		}
	}
	for (const content of provider?.inlineResources ?? []) {
		if (typeof content === "string" && content) explicitResources.push(content);
	}
	if (explicitResources.length > 0) {
		promptText += `\n\n## Explicit Input Resources\n${explicitResources.join("\n\n")}\n`;
	}
	fs.writeFileSync(promptPath, promptText, { encoding: "utf-8", mode: 0o600 });

	const providerTools = Array.isArray(provider?.tools) ? provider.tools : [];
	const args = [
		"--mode",
		"rpc",
		"--agent-dir",
		runAgentDir,
		"--session-dir",
		runDir,
		"--session-id",
		runId,
		"--model",
		`${model.provider}/${model.id}`,
		...(providerTools.length > 0 ? ["--tools", providerTools.join(",")] : ["--no-tools"]),
		"--no-extensions",
		"--no-skills",
		"--no-mcp",
		"--no-context-files",
		"--no-prompt-templates",
		"--no-themes",
		"--offline",
	];
	for (const extensionPath of provider?.extensions ?? []) {
		if (typeof extensionPath === "string" && extensionPath) args.push("--extension", extensionPath);
	}
	for (const skillPath of provider?.skills ?? []) {
		if (typeof skillPath === "string" && skillPath) args.push("--skill", skillPath);
	}
	args.push("--append-system-prompt", promptPath);
	if (thinkingLevel) args.push("--thinking", thinkingLevel);

	const invocation = getPiInvocation(args);
	const childEnv = { ...process.env, PI_CODING_AGENT_DIR: runAgentDir };
	const proc = spawn(invocation.command, invocation.args, {
		cwd,
		shell: false,
		detached: processGroupsEnabled(),
		stdio: ["pipe", "pipe", "pipe"],
		env: childEnv,
	});

	let resolveClose;
	const closePromise = new Promise((resolve) => {
		resolveClose = resolve;
	});

	let stderr = "";
	proc.stderr?.on("data", (chunk) => {
		stderr += chunk.toString();
		if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
	});
	proc.stdin?.on("error", () => {
		/* child exited while writing a command */
	});

	let nextCommandId = 1;
	const pendingResponses = new Map();
	const eventWaiters = new Set();
	let spawnError;
	let closed = false;
	let closeInfo;
	let actualModel = { provider: model.provider, id: model.id };
	let sessionFile = existingSessionFile;
	let lastAssistantError;
	let streamText = "";
	let accumulatedText = "";

	const emitEvent = (event) => {
		for (const waiter of [...eventWaiters]) waiter(event);
	};

	const stdoutAssembler = createLineAssembler((line) => {
		if (!line.trim()) return;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			return;
		}
		if (record?.type === "response" && record.id && pendingResponses.has(record.id)) {
			const { resolve, reject, timer } = pendingResponses.get(record.id);
			clearTimeout(timer);
			pendingResponses.delete(record.id);
			if (record.success === false) reject(new Error(record.error || `RPC command failed: ${record.command}`));
			else resolve(record.data ?? {});
			return;
		}
		if (record?.type === "message_start" && record.message?.role === "assistant") {
			streamText = "";
		}
		if (record?.type === "message_update") {
			const delta = record.assistantMessageEvent;
			if (delta?.type === "text_delta" && typeof delta.delta === "string") streamText += delta.delta;
		}
		if (record?.type === "message_end" && record.message?.role === "assistant") {
			if (record.message.stopReason === "error" || record.message.errorMessage) {
				lastAssistantError = record.message.errorMessage || "Assistant turn failed";
			}
			const text = extractMessageText(record.message);
			if (text.trim()) {
				accumulatedText = accumulatedText ? `${accumulatedText}\n\n${text}` : text;
				streamText = text;
			}
		}
		emitEvent(record);
	});

	proc.stdout?.on("data", (chunk) => {
		stdoutAssembler.push(chunk.toString("utf-8"));
	});
	proc.on("error", (error) => {
		spawnError = error;
		for (const { reject, timer } of pendingResponses.values()) {
			clearTimeout(timer);
			reject(error);
		}
		pendingResponses.clear();
		emitEvent({ type: "process_error", error });
	});
	proc.on("close", (code, signal) => {
		closed = true;
		closeInfo = { code, signal };
		const tail = stdoutAssembler.pending();
		if (tail.trim()) stdoutAssembler.push("\n");
		for (const { reject, timer } of pendingResponses.values()) {
			clearTimeout(timer);
			reject(new Error("Pi RPC child exited before responding"));
		}
		pendingResponses.clear();
		emitEvent({ type: "process_close", code, signal });
		resolveClose(closeInfo);
	});

	const sendCommand = (type, payload = {}, timeoutMs = RPC_START_TIMEOUT_MS) =>
		new Promise((resolve, reject) => {
			if (spawnError) {
				reject(spawnError);
				return;
			}
			if (closed) {
				reject(new Error("Pi RPC child is closed"));
				return;
			}
			const id = `cmd-${nextCommandId++}`;
			const timer = setTimeout(() => {
				pendingResponses.delete(id);
				reject(new Error(`RPC command timed out: ${type}`));
			}, timeoutMs);
			pendingResponses.set(id, { resolve, reject, timer });
			try {
				proc.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
			} catch (error) {
				clearTimeout(timer);
				pendingResponses.delete(id);
				reject(error);
			}
		});

	const waitForEvent = (predicate, timeoutMs) => {
		let cancel;
		let timer;
		const promise = new Promise((resolve, reject) => {
			const waiter = (event) => {
				if (!predicate(event)) return;
				if (timer) clearTimeout(timer);
				eventWaiters.delete(waiter);
				resolve(event);
			};
			if (typeof timeoutMs === "number") {
				timer = setTimeout(() => {
					eventWaiters.delete(waiter);
					reject(new Error("Timed out waiting for Pi RPC event"));
				}, timeoutMs);
			}
			cancel = () => {
				if (timer) clearTimeout(timer);
				eventWaiters.delete(waiter);
				resolve(undefined);
			};
			eventWaiters.add(waiter);
		});
		promise.cancel = cancel;
		return promise;
	};

	const sendAbortFireAndForget = () => {
		if (closed || spawnError) return;
		try {
			const id = `cmd-${nextCommandId++}`;
			proc.stdin.write(`${JSON.stringify({ id, type: "abort" })}\n`);
		} catch {
			/* ignore */
		}
	};

	const exec = {
		proc,
		pid: proc.pid,
		closePromise,
		sendCommand,
		waitForEvent,
		abortTurn: () => sendCommand("abort", {}, RPC_CONTROL_TIMEOUT_MS),
		sendAbortFireAndForget,
		captureState(state) {
			if (state?.sessionFile) sessionFile = state.sessionFile;
			if (state?.model?.provider && state?.model?.id) {
				actualModel = { provider: state.model.provider, id: state.model.id };
			}
		},
		resolveSessionFile() {
			if (sessionFile && fs.existsSync(sessionFile)) return sessionFile;
			if (!sessionFile) sessionFile = findSessionFileInRunDir(runDir);
			return sessionFile;
		},
		getPartialText() {
			if (accumulatedText && streamText && accumulatedText.endsWith(streamText)) return accumulatedText;
			if (accumulatedText && streamText) return `${accumulatedText}\n\n${streamText}`;
			return streamText || accumulatedText || "";
		},
		getLastAssistantError: () => lastAssistantError,
		getSessionFile: () => sessionFile,
		setSessionFile(value) {
			if (value) sessionFile = value;
		},
		getActualModel: () => actualModel,
		getStderr: () => stderr.trim(),
		isClosed: () => closed,
		getCloseInfo: () => closeInfo,
	};
	return exec;
}

async function confirmSessionSaved(sessionFile) {
	if (!sessionFile) return { ok: false, reason: "Pi RPC did not report a session file" };
	const deadline = Date.now() + 1_000;
	let lastReason = "session file does not exist";
	while (Date.now() < deadline) {
		try {
			if (fs.existsSync(sessionFile)) {
				const stat = fs.statSync(sessionFile);
				if (stat.size > 0) {
					const content = fs.readFileSync(sessionFile, "utf-8");
					const lines = content.split("\n").filter((line) => line.trim());
					if (lines.length > 0) {
						let header;
						try {
							header = JSON.parse(lines[0]);
						} catch {
							header = undefined;
						}
						if (header?.type === "session") {
							if (lines.length >= 2) return { ok: true, bytes: stat.size };
							lastReason = "session file has no persisted entries";
						} else {
							lastReason = "session file header is invalid";
						}
					} else {
						lastReason = "session file is empty";
					}
				} else {
					lastReason = "session file is empty";
				}
			} else {
				lastReason = "session file does not exist";
			}
		} catch (error) {
			lastReason = error instanceof Error ? error.message : String(error);
		}
		await delay(50);
	}
	return { ok: false, reason: lastReason };
}

async function shutdownGracefully(exec, graceMs = 3_000) {
	if (!exec) return;
	const proc = exec.proc;
	const pid = exec.pid;
	try {
		proc.stdin?.end();
	} catch {
		/* ignore */
	}
	let deadline = Date.now() + Math.min(graceMs, 2_000);
	while (Date.now() < deadline && isProcessGroupAlive(pid, proc)) await delay(30);
	if (isProcessGroupAlive(pid, proc)) {
		killProcessGroup(pid, "SIGTERM", proc);
		deadline = Date.now() + graceMs;
		while (Date.now() < deadline && isProcessGroupAlive(pid, proc)) await delay(30);
	}
	if (isProcessGroupAlive(pid, proc)) {
		killProcessGroup(pid, "SIGKILL", proc);
		deadline = Date.now() + 2_000;
		while (Date.now() < deadline && isProcessGroupAlive(pid, proc)) await delay(20);
	}
	await Promise.race([exec.closePromise, delay(1_000)]);
}

async function terminateProcessGroup(exec, graceMs = cancelGraceMs()) {
	const proc = exec.proc;
	const pid = exec.pid;
	exec.sendAbortFireAndForget();
	try {
		proc.stdin?.end();
	} catch {
		/* ignore */
	}
	killProcessGroup(pid, "SIGTERM", proc);
	const deadline = Date.now() + Math.max(0, graceMs);
	while (Date.now() < deadline && isProcessGroupAlive(pid, proc)) await delay(30);
	let forced = false;
	if (isProcessGroupAlive(pid, proc)) {
		forced = true;
		killProcessGroup(pid, "SIGKILL", proc);
		const killDeadline = Date.now() + 2_000;
		while (Date.now() < killDeadline && isProcessGroupAlive(pid, proc)) await delay(20);
	}
	await Promise.race([exec.closePromise, delay(1_000)]);
	return { forced, graceMs: Math.max(0, graceMs), pid };
}

function requestRuntimeControl(runtime, kind) {
	const priority = { pause: 1, timeout: 2, cancel: 3 };
	const current = runtime.controlRequested;
	if (current && priority[current] >= priority[kind]) return;
	runtime.controlRequested = kind;
	for (const waiter of [...runtime.controlWaiters]) {
		try {
			waiter();
		} catch {
			/* ignore waiter errors */
		}
	}
}

function waitForSettledOrControl(runtime, settledPromise) {
	if (runtime.controlRequested) return Promise.resolve({ kind: "control" });
	let waiter;
	const controlPromise = new Promise((resolve) => {
		waiter = () => resolve({ kind: "control" });
		runtime.controlWaiters.add(waiter);
	});
	return Promise.race([
		settledPromise.then((event) => ({ kind: "settled", event })),
		controlPromise,
	]).finally(() => {
		if (waiter) runtime.controlWaiters.delete(waiter);
	});
}

function resolveRunTimeoutMs(input) {
	const raw = input?.timeoutMs ?? input?.runTimeoutMs;
	if (raw !== undefined && raw !== null) {
		const parsed = Number(raw);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
	}
	return defaultRunTimeoutMs();
}

function cardWorkspace(runtime, input, exec) {
	const existing = runtime.record.card?.workspace ?? {};
	const workspace = {
		...existing,
		strategy: existing.strategy ?? "read-only",
		cwd: existing.cwd ?? input?.runCwd ?? input?.cwd ?? process.cwd(),
	};
	const sessionFile = existing.sessionFile ?? exec?.resolveSessionFile();
	if (sessionFile) workspace.sessionFile = sessionFile;
	return workspace;
}

function pushUnique(list, value) {
	if (value && !list.includes(value)) list.push(value);
}

function evaluateReviewCompletion({
	runtime,
	existing,
	workspace,
	input,
	finalText,
	evidence,
	limitations,
	validationPassed,
}) {
	const reviewContext = input?.reviewContext;
	if (!reviewContext) return {};
	if (!validationPassed) return {};
	if (
		existing.role !== "reviewer" ||
		existing.taskId === reviewContext.targetTaskId ||
		existing.runId === reviewContext.targetRunId
	) {
		return {
			status: "blocked",
			reason: "Self-review is forbidden: review requires an independent reviewer Task Run and Executor",
			nextActions: ["Create a separate reviewer Task Run for the candidate commit"],
			validationPassed: false,
		};
	}
	const target = findRuntime(runtime.scope, {
		taskId: reviewContext.targetTaskId,
		runId: reviewContext.targetRunId,
	});
	const targetCard = target?.record?.card;
	const targetCandidate = targetCard?.result?.candidateCommit ?? targetCard?.candidateCommit;
	if (
		!target ||
		targetCard?.status !== "completed" ||
		!targetCandidate ||
		targetCandidate.sha !== reviewContext.candidateCommit?.sha
	) {
		return {
			status: "blocked",
			reason: `Reviewed Commit binding failed: candidate commit ${reviewContext.candidateCommit?.sha ?? "unknown"} is no longer the completed implementer candidate`,
			nextActions: ["Create a new implementer Task Run and request a fresh independent review"],
			validationPassed: false,
		};
	}
	if (
		targetCard.workspace?.sessionFile &&
		workspace.sessionFile &&
		targetCard.workspace.sessionFile === workspace.sessionFile
	) {
		return {
			status: "blocked",
			reason: "Self-review is forbidden: reviewer must use an independent Task Run, Executor and session",
			nextActions: ["Create a separate reviewer Task Run"],
			validationPassed: false,
		};
	}
	const repositoryRoot =
		targetCard.workspace?.repositoryRoot ?? workspace.repositoryRoot ?? input.cwd;
	const commitSha = targetCandidate.sha;
	const commitCheck = runGit(repositoryRoot, ["cat-file", "-e", `${commitSha}^{commit}`], {
		allowFailure: true,
	});
	if (!commitCheck.ok) {
		return {
			status: "blocked",
			reason: `Reviewed Commit binding failed: commit ${commitSha} no longer exists in the repository`,
			nextActions: ["Create a new implementer Task Run and request a fresh independent review"],
			validationPassed: false,
		};
	}
	const baseCommit = reviewContext.baseState?.commit ?? targetCandidate.baseCommit;
	const scope = buildReviewScope(repositoryRoot, baseCommit, commitSha);
	const originalScope = reviewContext.reviewScope ?? {};
	const scopeMatches =
		scope.diffDigest === originalScope.diffDigest &&
		JSON.stringify(scope.changedFiles) === JSON.stringify(originalScope.changedFiles ?? []);
	if (!scopeMatches) {
		return {
			status: "blocked",
			reason: `Reviewed Commit binding failed: review scope for ${commitSha} drifted from the recorded scope`,
			nextActions: ["Request a fresh review against the exact candidate commit"],
			validationPassed: false,
		};
	}
	const decision = classifyReviewConclusion(finalText);
	const files = scope.changedFiles.map((entry) => `${entry.status}:${entry.path}`).join(", ") || "(none)";
	const reviewEvidence = [
		`Independent reviewer Task Run ${existing.taskId}/${existing.runId} (Executor session ${workspace.sessionFile}) is distinct from implementer Task Run ${reviewContext.targetTaskId}/${reviewContext.targetRunId}`,
		`Commit identity bound: ${commitSha}`,
		`Review scope bound: Base State ${baseCommit}..${commitSha}; files ${files}; diff digest ${scope.diffDigest}`,
		...(targetCard.workspace?.sessionFile
			? [`Implementer persistent session retained: ${targetCard.workspace.sessionFile}`]
			: []),
		`Review conclusion: ${decision}`,
	];
	evidence.push(...reviewEvidence);
	const review = {
		decision,
		summary:
			decision === "approved"
				? "Reviewer approved the exact candidate commit and scope"
				: "Reviewer rejected the candidate commit",
		commit: { ...targetCandidate },
		reviewScope: { ...scope },
		targetTaskId: reviewContext.targetTaskId,
		targetRunId: reviewContext.targetRunId,
		targetRole: "implementer",
		targetSessionFile: targetCard.workspace?.sessionFile ?? null,
		reviewerTaskId: existing.taskId,
		reviewerRunId: existing.runId,
		reviewerRole: "reviewer",
		reviewerSessionFile: workspace.sessionFile ?? null,
		evaluatedAt: nowIso(),
	};
	if (decision !== "approved") {
		pushUnique(limitations, "Reviewer did not approve the candidate commit; no Reviewed Commit was formed");
		return {
			review,
			status: "blocked",
			reason: `Reviewer rejected candidate commit ${commitSha}`,
			nextActions: [
				"Address the review findings with a new implementer Task Run; rejected candidate is not a Reviewed Commit",
			],
			validationPassed: false,
		};
	}
	const tree = runGit(repositoryRoot, ["rev-parse", `${commitSha}^{tree}`]).stdout;
	const reviewedCommit = {
		sha: commitSha,
		commitSha,
		commitId: commitSha,
		baseState: { ...(reviewContext.baseState ?? {}) },
		commit: {
			sha: commitSha,
			tree,
			branch: targetCandidate.branch,
			baseCommit,
		},
		conclusion: "approved",
		reviewConclusion: "approved",
		reviewScope: { ...scope },
		verificationEvidence: [...evidence],
		reviewer: {
			taskId: existing.taskId,
			runId: existing.runId,
			role: "reviewer",
			sessionFile: workspace.sessionFile ?? null,
		},
		implementer: {
			taskId: reviewContext.targetTaskId,
			runId: reviewContext.targetRunId,
			role: "implementer",
			sessionFile: targetCard.workspace?.sessionFile ?? null,
			candidateCommit: { ...targetCandidate },
		},
		reviewedAt: nowIso(),
	};
	return { review, reviewedCommit, status: "completed", validationPassed: true };
}

function finalizeNormal(runtime, exec, input, outcome) {
	const existing = runtime.record.card;
	const workspace = cardWorkspace(runtime, input, exec);
	const sessionFile = workspace.sessionFile;
	const finalText = outcome.finalText ?? "";
	let failureReason = outcome.failureReason;
	const evidence = [];
	const limitations = [];
	if (existing.provider) {
		evidence.push(`Selected Provider fixed for this Task Run: ${existing.provider}`);
	}
	evidence.push(
		failureReason
			? `Pi RPC child did not complete cleanly: ${failureReason}`
			: "Pi RPC child completed after agent_settled",
	);
	if (sessionFile && fs.existsSync(sessionFile)) {
		const size = fs.statSync(sessionFile).size;
		evidence.push(`Persistent Pi session saved: ${sessionFile} (${size} bytes)`);
		if (size <= 0) limitations.push("Persistent Pi session file is empty");
	} else {
		limitations.push("Persistent Pi session file was not found");
	}
	if (finalText.trim()) {
		evidence.push(`Assistant response captured (${finalText.trim().length} chars)`);
	} else {
		limitations.push("Assistant response was empty");
	}
	const stderr = exec?.getStderr?.() ?? "";
	if (stderr && failureReason) limitations.push(`Pi RPC stderr: ${stderr}`);

	let validationPassed =
		!failureReason &&
		Boolean(finalText.trim()) &&
		Boolean(sessionFile && fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0);

	let candidateCommit = existing.result?.candidateCommit ?? existing.candidateCommit;
	if (validationPassed && existing.role === "implementer" && workspace.isolation === "git-worktree") {
		try {
			const created = createCandidateCommit(workspace.worktree, {
				taskId: existing.taskId,
				runId: existing.runId,
				branch: workspace.branch,
				baseCommit: workspace.baseState?.commit,
				repositoryRoot: workspace.repositoryRoot,
			});
			if (created) {
				candidateCommit = created;
				evidence.push(
					`Candidate commit created: ${created.sha} on branch ${created.branch} from Base State ${created.baseCommit}`,
				);
			} else {
				pushUnique(limitations, "Implementer produced no file changes; no candidate commit was created");
			}
			if (/reviewed\s+commit/i.test(finalText)) {
				evidence.push(
					"Implementation output cannot declare a Reviewed Commit; a separate reviewer Task Run is required",
				);
			}
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			failureReason = `Candidate commit creation failed: ${reason}`;
			validationPassed = false;
			evidence.push(`Candidate commit creation failed: ${reason}`);
		}
	}

	let status = failureReason ? "failed" : "completed";
	let reason = failureReason;
	let nextActions =
		status === "completed"
			? []
			: [
					status === "blocked"
						? "Resolve the blocked reason before retrying"
						: "Inspect the run evidence; retry creates a new Task Run",
				];
	if (status === "completed" && !validationPassed) {
		status = "blocked";
		reason = `Result Validator rejected the Task Run: ${limitations.join("; ") || "missing evidence"}`;
	}
	let review;
	let reviewedCommit;
	if (status === "completed" && validationPassed && input?.reviewContext) {
		const reviewResult = evaluateReviewCompletion({
			runtime,
			existing,
			workspace,
			input,
			finalText,
			evidence,
			limitations,
			validationPassed,
		});
		if (reviewResult.status) status = reviewResult.status;
		if (reviewResult.reason) reason = reviewResult.reason;
		if (reviewResult.nextActions) nextActions = reviewResult.nextActions;
		if (reviewResult.validationPassed !== undefined) validationPassed = reviewResult.validationPassed;
		review = reviewResult.review;
		reviewedCommit = reviewResult.reviewedCommit;
	}

	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status,
		role: existing.role,
		model: exec?.getActualModel?.() ?? input.model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace,
		output: finalText,
		candidateCommit,
		reviewedCommit,
		review,
		validation: {
			validator: "minimal-read-only-v1",
			passed: validationPassed,
			evidence,
		},
		limitations,
		nextActions,
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	if (reviewedCommit) reviewedCommit.verificationEvidence = [...evidence];
	persistRecord(runtime);
	notifyWaiters(runtime);
	return cardView(runtime);
}

function finalizeFailed(runtime, exec, input, error) {
	const existing = runtime.record.card;
	const reason = error instanceof Error ? error.message : String(error);
	const workspace = cardWorkspace(runtime, input, exec);
	const evidence = [...(existing.validation?.evidence ?? [])];
	evidence.push(`Task Run failed: ${reason}`);
	const limitations = [...(existing.limitations ?? [])];
	pushUnique(limitations, "Task Run did not complete");
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "failed",
		role: existing.role,
		model: exec?.getActualModel?.() ?? input?.model ?? existing.model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace,
		output: existing.result?.output || exec?.getPartialText?.() || "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Inspect the failure reason and start a new Task Run"],
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	notifyWaiters(runtime);
	return cardView(runtime);
}

function finalizeSuspended(runtime, exec, input, pauseResult) {
	const existing = runtime.record.card;
	const workspace = cardWorkspace(runtime, input, exec);
	if (pauseResult.sessionFile) workspace.sessionFile = pauseResult.sessionFile;
	const output = existing.result?.output || exec?.getPartialText?.() || "";
	const evidence = [...(existing.validation?.evidence ?? [])];
	evidence.push(
		`Paused after aborting the current Pi turn; Pi session saved: ${workspace.sessionFile} (${pauseResult.bytes} bytes)`,
	);
	const limitations = [...(existing.limitations ?? [])];
	pushUnique(limitations, "Task Run is suspended; resume continues the same Pi session and Run Workspace");
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "suspended",
		role: existing.role,
		model: exec?.getActualModel?.() ?? input.model ?? existing.model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace,
		output,
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Use resume to continue this Task Run"],
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	notifyWaiters(runtime);
	return cardView(runtime);
}

function finalizeTerminated(runtime, exec, input, terminal) {
	const existing = runtime.record.card;
	const workspace = cardWorkspace(runtime, input, exec);
	const sessionFile = workspace.sessionFile;
	const partial = exec?.getPartialText?.() || existing.result?.output || "";
	const evidence = [...(existing.validation?.evidence ?? [])];
	const limitations = [...(existing.limitations ?? [])];

	if (terminal.kind === "timed-out") {
		evidence.push(`Task Run timed out after ${terminal.timeoutMs}ms`);
	} else {
		evidence.push(
			terminal.previousStatus === "suspended"
				? "Cancel requested while suspended; no Executor process was running"
				: "Cancel requested; sent graceful termination to the Executor process group",
		);
	}
	if (terminal.termination) {
		if (terminal.termination.forced) {
			evidence.push(
				`Process group ${terminal.termination.pid} did not exit within ${terminal.termination.graceMs}ms grace; SIGKILL sent to the process group`,
			);
		} else {
			evidence.push(
				`Process group ${terminal.termination.pid} terminated within ${terminal.termination.graceMs}ms grace`,
			);
		}
	}
	if (sessionFile && fs.existsSync(sessionFile)) {
		const size = fs.statSync(sessionFile).size;
		evidence.push(`Persistent Pi session retained: ${sessionFile} (${size} bytes)`);
	} else {
		pushUnique(limitations, "Persistent Pi session file was not found");
	}
	if (partial.trim()) {
		evidence.push(`Partial output retained (${partial.trim().length} chars)`);
		pushUnique(limitations, "Partial output retained");
	} else {
		pushUnique(limitations, "No output was captured before termination");
	}
	if (terminal.kind === "timed-out") {
		pushUnique(limitations, "Task Run timed out");
	} else {
		pushUnique(limitations, "Task Run was cancelled");
	}

	const reason =
		terminal.kind === "timed-out"
			? `Task Run timed out after ${terminal.timeoutMs}ms`
			: "Task Run cancelled";
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: terminal.kind,
		role: existing.role,
		model: exec?.getActualModel?.() ?? input?.model ?? existing.model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace,
		output: partial,
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Create a new Task Run to redo this work"],
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	notifyWaiters(runtime);
	return cardView(runtime);
}

async function pauseExecutor(runtime, exec) {
	try {
		await exec.abortTurn();
	} catch (error) {
		if (runtime.controlRequested && runtime.controlRequested !== "pause") return { ok: false, superseded: true };
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `Pause failed while aborting the current Pi turn: ${reason}` };
	}
	if (runtime.controlRequested && runtime.controlRequested !== "pause") return { ok: false, superseded: true };

	let state;
	try {
		state = await exec.sendCommand("get_state");
	} catch (error) {
		if (runtime.controlRequested && runtime.controlRequested !== "pause") return { ok: false, superseded: true };
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `Pause failed while confirming Pi session state: ${reason}` };
	}
	exec.captureState(state);
	if (runtime.controlRequested && runtime.controlRequested !== "pause") return { ok: false, superseded: true };

	const sessionFile = state?.sessionFile ?? exec.getSessionFile() ?? exec.resolveSessionFile();
	const confirmation = await confirmSessionSaved(sessionFile);
	if (!confirmation.ok) {
		return {
			ok: false,
			reason: `Pause could not confirm that the Pi session was saved: ${confirmation.reason}`,
		};
	}
	if (runtime.controlRequested && runtime.controlRequested !== "pause") return { ok: false, superseded: true };
	await shutdownGracefully(exec, 3_000);
	return { ok: true, sessionFile, bytes: confirmation.bytes };
}

async function handleControlOutcome(runtime, exec, input, initialControl, timeoutMs) {
	let control = runtime.controlRequested ?? initialControl;
	while (true) {
		const current = runtime.controlRequested ?? control;
		if (current === "pause") {
			const paused = await pauseExecutor(runtime, exec);
			if (paused.ok) {
				const latest = runtime.controlRequested ?? "pause";
				if (latest === "pause") return finalizeSuspended(runtime, exec, input, paused);
				control = latest;
				continue;
			}
			if (paused.superseded) {
				control = runtime.controlRequested ?? "cancel";
				continue;
			}
			return finalizeFailed(runtime, exec, input, new Error(paused.reason));
		}
		const terminalKind = current === "timeout" && runtime.controlRequested !== "cancel" ? "timed-out" : "cancelled";
		const termination = await terminateProcessGroup(exec, cancelGraceMs());
		if (terminalKind === "timed-out") {
			return finalizeTerminated(runtime, exec, input, {
				kind: "timed-out",
				timeoutMs,
				termination,
			});
		}
		return finalizeTerminated(runtime, exec, input, {
			kind: "cancelled",
			termination,
			previousStatus: runtime.record.card.status,
		});
	}
}

function startRunLoop(runtime, input, prompt) {
	activeTaskIds.add(runtime.taskId);
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	runtime.controlRequested = null;
	runtime.executor = undefined;
	const promise = runLoop(runtime, input, prompt)
		.catch((error) => {
			if (!TERMINAL_STATUSES.has(runtime.record.card.status) && runtime.record.card.status !== "suspended") {
				const existing = runtime.record.card;
				const reason = error instanceof Error ? error.message : String(error);
				const workspace = { ...(existing.workspace ?? { cwd: input?.cwd ?? process.cwd(), strategy: "read-only" }) };
				runtime.record.card = makeCard({
					taskId: existing.taskId,
					runId: existing.runId,
					status: "failed",
					role: existing.role,
					model: existing.model ?? input?.model,
					provider: existing.provider,
					providerDescriptor: existing.providerDescriptor,
					providerSelection: existing.providerSelection,
					bundle: existing.bundle,
					capabilities: existing.capabilities,
					sideEffect: existing.sideEffect,
					approval: existing.approval,
					cleanup: existing.cleanup,
					workspace,
					validation: { validator: "minimal-read-only-v1", passed: false, evidence: [`Supervisor failed to run Task Run: ${reason}`] },
					limitations: ["Task Run state could not be finalized"],
					nextActions: ["Inspect the Supervisor failure and start a new Task Run"],
					reason,
					sourceSession: existing.sourceSession,
					createdAt: existing.createdAt,
				});
				persistRecord(runtime);
				notifyWaiters(runtime);
			}
		})
		.finally(() => {
			runtime.runPromise = undefined;
			runtime.executor = undefined;
			activeTaskIds.delete(runtime.taskId);
			notifyWaiters(runtime);
			touchIdle();
		});
	runtime.runPromise = promise;
	return promise;
}

async function runLoop(runtime, input, prompt) {
	const { runId } = runtime.record.card;
	const runDir = path.join(runtime.dir, "run");
	fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(runDir, 0o700);
	} catch {
		/* best effort */
	}

	const roleProfile = BUILTIN_ROLES[input.role];
	const provider = input?.selection?.provider ?? runtime.record.input?.selection?.provider;
	if (!roleProfile) throw new Error(`Unknown Role Profile: ${input.role}`);
	if (!input.model) throw new Error("No model selected for the Delegated Task");

	const timeoutMs = resolveRunTimeoutMs(input);
	let timeoutTimer;
	let exec;

	try {
		exec = createRpcExecutor({
			runAgentDir: agentDir,
			cwd: input.runCwd ?? input.cwd,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			roleProfile,
			provider,
			runDir,
			runId,
			existingSessionFile: runtime.record.card?.workspace?.sessionFile,
		});
		runtime.executor = exec;

		if (runtime.controlRequested) {
			return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
		}

		timeoutTimer = setTimeout(() => requestRuntimeControl(runtime, "timeout"), Math.max(0, timeoutMs));
		timeoutTimer.unref?.();

		const state = await exec.sendCommand("get_state");
		exec.captureState(state);
		await exec.sendCommand("set_auto_retry", { enabled: false });

		if (runtime.controlRequested) {
			return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
		}

		const settledPromise = exec.waitForEvent((event) => event?.type === "agent_settled", undefined);
		let promptResponse;
		try {
			promptResponse = await exec.sendCommand("prompt", { message: prompt });
		} catch (error) {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			if (runtime.controlRequested) {
				return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
			}
			throw error;
		}
		const disposition = promptResponse?.disposition;
		if (disposition === "handled") {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			return finalizeNormal(runtime, exec, input, {
				finalText: "",
				failureReason: "Prompt was handled without starting an agent run",
			});
		}

		const race = await waitForSettledOrControl(runtime, settledPromise);
		if (race.kind === "control" || runtime.controlRequested) {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			return await handleControlOutcome(
				runtime,
				exec,
				input,
				race.control ?? runtime.controlRequested,
				timeoutMs,
			);
		}

		const settled = race.event;
		let failureReason = settled?.aborted ? "Pi RPC run was aborted" : undefined;
		const last = await exec.sendCommand("get_last_assistant_text");
		const finalText = typeof last?.text === "string" ? last.text : "";
		if (!failureReason && !finalText && exec.getLastAssistantError()) failureReason = exec.getLastAssistantError();
		return finalizeNormal(runtime, exec, input, { finalText, failureReason });
	} catch (error) {
		if (runtime.controlRequested) {
			try {
				return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
			} catch (controlError) {
				return finalizeFailed(runtime, exec, input, controlError);
			}
		}
		return finalizeFailed(runtime, exec, input, error);
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		if (exec && !exec.isClosed()) await shutdownGracefully(exec, 2_000);
	}
}

function validateTaskParams({ roleName, task, model, cwd }) {
	if (!task.trim()) {
		return {
			reason: "Task input is empty",
			nextActions: ["Provide a non-empty task description"],
		};
	}
	if (!BUILTIN_ROLES[roleName]) {
		return {
			reason: `Unknown Role Profile: ${roleName}. Available: ${Object.keys(BUILTIN_ROLES).join(", ")}`,
			nextActions: ["Choose an available read-only Role Profile"],
		};
	}
	if (!model || typeof model.provider !== "string" || typeof model.id !== "string") {
		return {
			reason: "No model selected for the Delegated Task",
			nextActions: ["Select an available model in the parent Pi session"],
		};
	}
	if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
		return {
			reason: `Task workspace does not exist: ${cwd}`,
			nextActions: ["Run the task from an existing workspace directory"],
		};
	}
	return undefined;
}

function normalizeReviewScopeParam(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "string") return value.trim() || undefined;
	if (Array.isArray(value)) return value.map((item) => String(item)).join(", ");
	if (typeof value === "object") return JSON.stringify(value);
	return String(value);
}

function pickNonEmptyString(...values) {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function detectReviewIntent(params, action, cwd, roleName) {
	const explicitAction = action === "review";
	if (!explicitAction && roleName !== "reviewer") return undefined;
	let targetTaskId = pickNonEmptyString(params.targetTaskId, params.reviewTaskId);
	let targetRunId = pickNonEmptyString(params.targetRunId, params.reviewRunId);
	let commit = pickNonEmptyString(params.commit, params.candidateCommit);
	if (explicitAction || action === "run" || action === "start") {
		targetTaskId = targetTaskId ?? pickNonEmptyString(params.taskId);
		targetRunId = targetRunId ?? pickNonEmptyString(params.runId);
	}
	if (!explicitAction && roleName === "reviewer" && !targetTaskId && !targetRunId && !commit) {
		const text = typeof params.task === "string" ? params.task : "";
		const idMatch = text.match(/\b(task-[0-9a-fA-F-]{8,}|run-[0-9a-fA-F-]{8,})\b/);
		if (idMatch) {
			if (idMatch[1].startsWith("task-")) targetTaskId = idMatch[1];
			else targetRunId = idMatch[1];
		} else {
			const shaMatch = text.match(/\b[0-9a-f]{40}\b/);
			if (shaMatch) {
				commit = shaMatch[0];
				const scope = makeScope(cwd);
				const found = loadScopeRuntimes(scope).find((runtime) => {
					const candidate =
						runtime.record.card?.result?.candidateCommit ?? runtime.record.card?.candidateCommit;
					return candidate?.sha === commit;
				});
				if (found) targetTaskId = found.taskId;
			}
		}
	}
	if (!explicitAction && !targetTaskId && !targetRunId && !commit) return undefined;
	return {
		targetTaskId,
		targetRunId,
		commit,
		requestedScope: normalizeReviewScopeParam(params.reviewScope ?? params.scope),
	};
}

function resolveReviewTarget(intent, scope) {
	if (!intent.targetTaskId && !intent.targetRunId && !intent.commit) {
		return {
			ok: false,
			reason: "Review requires a target implementer Task ID, Run ID or candidate commit",
			nextActions: ["Pass the implementer Task ID/Run ID from its Result Card"],
		};
	}
	let target = findRuntime(scope, { taskId: intent.targetTaskId, runId: intent.targetRunId });
	if (!target && intent.commit) {
		target = loadScopeRuntimes(scope).find((runtime) => {
			const candidate = runtime.record.card?.result?.candidateCommit ?? runtime.record.card?.candidateCommit;
			return candidate?.sha === intent.commit;
		});
	}
	if (!target) {
		return {
			ok: false,
			reason: "Review target Task Run not found in current Task Scope",
			nextActions: ["Use status/list to select a completed implementer Task Run in this Task Scope"],
		};
	}
	const card = target.record.card;
	if (card.role !== "implementer") {
		return {
			ok: false,
			reason: `Review target ${target.taskId}/${card.runId} is a ${card.role} Task Run, not an implementer candidate; self-review and non-candidate targets are blocked`,
			nextActions: ["Request review only for a completed implementer Task Run with a candidate commit"],
		};
	}
	if (card.status !== "completed") {
		return {
			ok: false,
			reason: `Cannot review ${card.status} implementer Task Run ${target.taskId}; only completed candidate commits can be reviewed`,
			nextActions: ["Create a new implementer Task Run that completes with a candidate commit"],
		};
	}
	const candidate = card.result?.candidateCommit ?? card.candidateCommit;
	if (!candidate?.sha) {
		return {
			ok: false,
			reason: `Implementer Task Run ${target.taskId} has no candidate commit to review`,
			nextActions: ["Create a new implementer Task Run that produces a candidate commit"],
		};
	}
	if (intent.commit && intent.commit.toLowerCase() !== candidate.sha.toLowerCase()) {
		return {
			ok: false,
			reason: `Review commit identity mismatch: requested ${intent.commit} does not match candidate commit ${candidate.sha}`,
			nextActions: ["Pass the exact candidate commit identity from the implementer Result Card"],
		};
	}
	const repositoryRoot = card.workspace?.repositoryRoot ?? target.record.input?.cwd;
	if (!repositoryRoot) {
		return {
			ok: false,
			reason: `Candidate commit ${candidate.sha} has no recorded repository for review`,
			nextActions: ["Create a new implementer Task Run in a Git repository"],
		};
	}
	const commitCheck = runGit(repositoryRoot, ["cat-file", "-e", `${candidate.sha}^{commit}`], {
		allowFailure: true,
	});
	if (!commitCheck.ok) {
		return {
			ok: false,
			reason: `Candidate commit ${candidate.sha} no longer exists in repository ${repositoryRoot}`,
			nextActions: ["Create a new implementer Task Run and request a fresh review"],
		};
	}
	const baseState = { ...(card.workspace?.baseState ?? {}) };
	if (!baseState.kind) baseState.kind = "git";
	if (!baseState.commit) baseState.commit = candidate.baseCommit;
	if (!baseState.repositoryRoot) baseState.repositoryRoot = repositoryRoot;
	let reviewScope;
	try {
		reviewScope = buildReviewScope(repositoryRoot, baseState.commit, candidate.sha);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			reason: `Cannot compute review scope for candidate commit ${candidate.sha}: ${reason}`,
			nextActions: ["Verify the Base State and candidate commit in the target repository"],
		};
	}
	return {
		ok: true,
		target,
		candidate,
		repositoryRoot,
		baseState,
		scope: reviewScope,
		requestedScope: intent.requestedScope,
	};
}

function createTaskRun(params, action) {
	let roleName = typeof params.role === "string" && params.role ? params.role : "scout";
	let task = typeof params.task === "string" ? params.task : "";
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const model = params.model;
	const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;
	const sourceSession = normalizeSession(params.sourceSession);
	const rawTimeout = params.timeoutMs ?? params.timeout;
	const timeoutMs =
		rawTimeout !== undefined && rawTimeout !== null ? parseTimeoutMs({ timeoutMs: rawTimeout }) : undefined;

	const intent = detectReviewIntent(params, action, cwd, roleName);
	let reviewIntent;
	if (
		action === "review" ||
		(roleName === "reviewer" && intent && (intent.targetTaskId || intent.targetRunId || intent.commit))
	) {
		reviewIntent = intent ?? { requestedScope: normalizeReviewScopeParam(params.reviewScope ?? params.scope) };
		roleName = "reviewer";
		if (!task.trim()) {
			task = "Review the candidate commit against its Base State and report a conclusion.";
		}
	}
	const roleProfile = BUILTIN_ROLES[roleName];

	const scope = makeScope(cwd);
	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: roleProfile?.workspaceStrategy ?? "read-only", cwd };
	const timeoutFields = timeoutMs !== undefined ? { timeoutMs } : {};

	const registerBlocked = ({
		reason,
		nextActions,
		validator = "minimal-read-only-v1",
		evidence,
		limitations = ["Task did not complete"],
		workspace = baseWorkspace,
		selectionInfo,
	}) => {
		const cardExtras = selectionInfo
			? {
					...(selectionInfo.bundle ? { bundle: selectionInfo.bundle } : {}),
					...(selectionInfo.capabilities ? { capabilities: selectionInfo.capabilities } : {}),
					...(selectionInfo.candidates ? { candidates: selectionInfo.candidates } : {}),
					...(selectionInfo.requestedProvider ? { requestedProvider: selectionInfo.requestedProvider } : {}),
				}
			: {};
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			...cardExtras,
			workspace,
			validation: {
				validator,
				passed: false,
				evidence: [...new Set(evidence ?? [reason])],
			},
			limitations,
			nextActions,
			reason,
			sourceSession,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: {
				...params,
				role: roleName,
				task,
				cwd,
				...timeoutFields,
				...(selectionInfo?.selectionInput ?? {}),
			},
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	};

	const blocked = validateTaskParams({ roleName, task, model, cwd });
	if (blocked) {
		return registerBlocked({ reason: blocked.reason, nextActions: blocked.nextActions });
	}

	let reviewPreflight;
	if (reviewIntent) {
		reviewPreflight = resolveReviewTarget(reviewIntent, scope);
		if (!reviewPreflight.ok) {
			return registerBlocked({
				reason: reviewPreflight.reason,
				nextActions: reviewPreflight.nextActions,
				validator: "code-workspace-review-v1",
				evidence: [reviewPreflight.reason],
				limitations: ["Task Run was blocked before independent reviewer Executor start"],
			});
		}
	}

	const requestedCapabilities = collectRequestedCapabilities(params);
	const requestedProvider =
		typeof params.provider === "string" && params.provider.trim()
			? params.provider.trim()
			: typeof params.providerId === "string" && params.providerId.trim()
				? params.providerId.trim()
				: undefined;
	const requestedBundle =
		typeof params.bundle === "string" && params.bundle.trim() ? params.bundle.trim() : undefined;
	const selection = resolveProviderSelection({
		agentDir,
		cwd,
		roleName,
		capabilities: requestedCapabilities,
		requestedProvider,
		requestedBundle,
	});

	if (!selection.ok) {
		const evidence = [selection.reason, ...(selection.evidence ?? [])].filter(Boolean);
		return registerBlocked({
			reason: selection.reason,
			nextActions: selection.nextActions ?? ["Use action providers to inspect the Provider Registry"],
			validator: "capability-provider-preflight-v1",
			evidence,
			limitations: ["Task Run was blocked before Executor start"],
			selectionInfo: {
				bundle: selection.bundle,
				capabilities: selection.requiredCapabilities,
				candidates: selection.candidates,
				requestedProvider: selection.requestedProvider ?? requestedProvider,
				selectionInput: {
					selection: {
						requiredCapabilities: selection.requiredCapabilities,
						bundle: selection.bundle,
						requestedProvider: selection.requestedProvider ?? requestedProvider,
					},
				},
			},
		});
	}

	let workspace = baseWorkspace;
	if (CODE_ROLES.has(roleName)) {
		const gitInfo = reviewPreflight
			? {
					repositoryRoot: reviewPreflight.repositoryRoot,
					baseCommit: reviewPreflight.baseState?.commit ?? reviewPreflight.candidate.baseCommit,
					baseBranch: reviewPreflight.baseState?.branch ?? null,
					dirty: Boolean(reviewPreflight.baseState?.dirty),
					statusEntries: reviewPreflight.baseState?.workspaceState?.entries ?? [],
				}
			: detectGitWorkspace(cwd);
		if (gitInfo) {
			if (!gitInfo.baseCommit) {
				return registerBlocked({
					reason: "Git repository has no Base State commit for this code Task Run",
					nextActions: ["Commit a Base State before delegating a code Task Run"],
					validator: "code-workspace-review-v1",
					evidence: ["Git repository HEAD could not be resolved"],
					limitations: ["Task Run was blocked before Run Workspace allocation"],
				});
			}
			try {
				const baseState = reviewPreflight
					? {
							...(reviewPreflight.baseState ?? {}),
							kind: "git",
							commit: gitInfo.baseCommit,
							repositoryRoot: reviewPreflight.repositoryRoot,
						}
					: baseStateFromGit(gitInfo);
				workspace = createGitRunWorkspace({
					runtimeDir: taskDir(scope, taskId),
					runId,
					roleStrategy: roleProfile?.workspaceStrategy ?? "read-only",
					startCommit: reviewPreflight ? reviewPreflight.candidate.sha : gitInfo.baseCommit,
					baseState,
					branchPrefix: reviewPreflight ? "review" : "run",
				});
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return registerBlocked({
					reason: `Run Workspace Git worktree creation failed: ${reason}`,
					nextActions: ["Verify the Git repository Base State and worktree support"],
					validator: "code-workspace-review-v1",
					evidence: [reason],
					limitations: ["Task Run was blocked before Executor start"],
				});
			}
		}
	}

	const reviewContext = reviewPreflight?.ok
		? {
				targetTaskId: reviewPreflight.target.taskId,
				targetRunId: reviewPreflight.target.record.card.runId,
				targetRole: "implementer",
				candidateCommit: reviewPreflight.candidate,
				baseState: reviewPreflight.baseState,
				reviewScope: reviewPreflight.scope,
				...(reviewPreflight.requestedScope ? { requestedScope: reviewPreflight.requestedScope } : {}),
			}
		: undefined;

	const provider = selection.provider;
	const providerView = selection.providerView;
	const sideEffect = provider.sideEffect ?? "read";
	const requiresApproval = sideEffect === "controlled-delivery" || sideEffect === "external-action";
	const card = makeCard({
		taskId,
		runId,
		status: requiresApproval ? "awaiting-approval" : "running",
		role: roleName,
		model,
		provider: provider.id,
		providerDescriptor: providerView,
		providerSelection: {
			providerId: provider.id,
			bundle: selection.bundle,
			capabilities: selection.requiredCapabilities,
			autoSelected: selection.autoSelected,
			probe: selection.probe,
		},
		bundle: selection.bundle,
		capabilities: selection.requiredCapabilities,
		sideEffect,
		workspace,
		...(reviewContext ? { review: { decision: "pending", targetTaskId: reviewContext.targetTaskId, targetRunId: reviewContext.targetRunId, commit: reviewContext.candidateCommit } } : {}),
		validation: {
			validator: "capability-provider-preflight-v1",
			passed: false,
			evidence: [
				requiresApproval
					? `Task Run awaits approval for ${sideEffect} side effect before Executor start`
					: "Task Run started in background",
				`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
				...(workspace.isolation === "git-worktree"
					? [`Git worktree ${workspace.worktree} on branch ${workspace.branch} from Base State ${workspace.baseState?.commit}`]
					: []),
			],
		},
		nextActions: [
			requiresApproval
				? "Confirm or reject the pending approval in an active Pi UI"
				: "Use status or await to observe this Task Run",
		],
		sourceSession,
	});
	const input = {
		...params,
		role: roleName,
		task,
		cwd,
		runCwd: workspace.cwd,
		...timeoutFields,
		...(reviewContext ? { reviewContext } : {}),
		selection: {
			provider,
			providerId: provider.id,
			providerView,
			role: roleName,
			bundle: selection.bundle,
			requiredCapabilities: selection.requiredCapabilities,
			autoSelected: selection.autoSelected,
			probe: selection.probe,
		},
	};
	const record = {
		version: 1,
		scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
		input,
		card,
		audit: [],
		approvals: [],
		generation: 0,
	};
	const runtime = registerRuntime(scope, taskId, record);
	auditAction(runtime, action, sourceSession);
	if (requiresApproval) {
		createApprovalRequest(runtime, {
			action: "run",
			sideEffect,
			target: provider.id,
			summary: `Run ${roleName} task using Provider ${provider.id}`,
			impact: `Starts a Pi RPC Executor that may perform a ${sideEffect} side effect: ${task}`,
			parameters: {
				action: "run",
				taskId,
				runId,
				role: roleName,
				provider: provider.id,
				bundle: selection.bundle,
				capabilities: selection.requiredCapabilities,
				task,
				cwd,
			},
			sourceSession,
			previousStatus: "running",
		});
		return runtime;
	}
	const prompt = reviewContext ? buildReviewPrompt(task, reviewContext) : task;
	startRunLoop(runtime, input, prompt);
	return runtime;
}

function performCleanupArtifacts(runtime, sourceSession) {
	const runDir = path.resolve(runtime.dir, "run");
	const taskRoot = path.resolve(runtime.dir);
	if (runDir !== path.join(taskRoot, "run")) {
		throw new Error("Refusing to cleanup a path outside Supervisor-owned Task Run storage");
	}
	const existed = fs.existsSync(runDir);
	if (existed) fs.rmSync(runDir, { recursive: true, force: true });
	const cleanup = {
		status: "completed",
		action: "cleanup",
		target: runDir,
		removed: existed ? [runDir] : [],
		kept: [path.join(taskRoot, "task.json")],
		decidedBy: normalizeSession(sourceSession),
		executedAt: nowIso(),
		sideEffect: "controlled-delivery",
	};
	runtime.record.cleanup = cleanup;
	return cleanup;
}

async function handleApply(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	const action = typeof params.action === "string" ? params.action.trim() : "";
	if (!runtime) return notFoundCard(scope, params, `apply:${action || "unknown"}`);
	if (action === "cleanup") {
		auditAction(runtime, "cleanup", sourceSession);
		const status = runtime.record.card.status;
		if (status === "running" || status === "queued") {
			return cardView(runtime, {
				reason: `Cannot cleanup ${status} Task Run; cancel it first so the controlled action is not executed in parallel`,
			});
		}
		if (status === "awaiting-approval") {
			const approvals = [...(runtime.record.approvals ?? [])].reverse();
			const awaitingRun = approvals.find((item) => item.action === "run" && item.status !== "superseded");
			const awaitingCleanup = approvals.find((item) => item.action === "cleanup" && item.status !== "superseded");
			if (awaitingRun && !awaitingCleanup) {
				return cardView(runtime, {
					reason: "Cannot cleanup while a Task Run approval is awaiting decision; cancel the Task Run first",
				});
			}
		}
		const runDir = path.resolve(runtime.dir, "run");
		let target = runDir;
		if (typeof params.target === "string" && params.target.trim()) {
			const requestedTarget = path.resolve(params.target.trim());
			if (requestedTarget !== runDir && !requestedTarget.startsWith(`${runDir}${path.sep}`)) {
				return cardView(runtime, {
					reason: "cleanup target must be Supervisor-owned Task Run artifacts, never a project or external target",
				});
			}
			target = requestedTarget;
		}
		const previousStatus =
			status === "awaiting-approval"
				? runtime.record.previousStatus ??
					[...(runtime.record.approvals ?? [])].reverse().find((item) => item.previousStatus)?.previousStatus ??
					"completed"
				: status;
		const parameters = {
			action: "cleanup",
			taskId: runtime.taskId,
			runId: runtime.record.card.runId,
			target,
		};
		createApprovalRequest(runtime, {
			action: "cleanup",
			sideEffect: "controlled-delivery",
			target,
			summary: `Cleanup Task Run artifacts and persistent session for ${runtime.taskId}/${runtime.record.card.runId}`,
			impact:
				"Removes Supervisor-owned Run artifacts, session and staged workspace; retains Task record summary and never touches delivered project targets.",
			parameters,
			sourceSession,
			previousStatus,
		});
		return cardView(runtime);
	}
	if (action === "promote" || action === "integrate") {
		auditAction(runtime, `apply:${action}`, sourceSession);
		return cardView(runtime, {
			status: "blocked",
			reason: `${action} is not available yet; only subagent_apply cleanup is implemented`,
		});
	}
	return cardView(runtime, { reason: `Unknown subagent_apply action: ${action}` });
}

async function handleApprove(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "approve");
	auditAction(runtime, "approve", sourceSession);
	const card = runtime.record.card;
	if (card.status !== "awaiting-approval") {
		return cardView(runtime, {
			reason: `Cannot approve an action for ${card.status} Task Run; no pending approval is active`,
		});
	}
	const requestId =
		typeof params.requestId === "string"
			? params.requestId
			: typeof params.approvalRequestId === "string"
				? params.approvalRequestId
				: "";
	const approval = [...(runtime.record.approvals ?? [])]
		.reverse()
		.find((item) => item.requestId === requestId);
	if (!approval) {
		return cardView(runtime, { reason: "Approval request was not found for this Task Run" });
	}
	if (approval.status !== "pending") {
		return cardView(runtime, { reason: `Approval request is ${approval.status} and cannot be reused` });
	}
	if (
		approval.runId !== card.runId ||
		(approval.generation ?? 0) !== (runtime.record.generation ?? 0) ||
		approval.sideEffect !== card.sideEffect
	) {
		return cardView(runtime, { reason: "Approval request binding no longer matches this Task Run" });
	}
	if (approval.parameters && digestValue(approval.parameters) !== approval.parametersDigest) {
		return cardView(runtime, { reason: "Approval request parameter digest does not match" });
	}
	if (expireApproval(approval)) {
		runtime.record.card = {
			...card,
			approval: publicApprovalView(approval),
			updatedAt: nowIso(),
		};
		persistRecord(runtime);
		auditAction(runtime, "approval-expired", sourceSession);
		return cardView(runtime, { reason: "Approval request expired before user confirmation" });
	}

	// The approval credential is minted inside the Supervisor, bound to this
	// Task Run/action/target/parameter digest/expiry, and consumed immediately.
	// It is never persisted in raw form and never returned to the model.
	const rawCredential = crypto.randomBytes(32).toString("hex");
	const credential = {
		requestId: approval.requestId,
		digest: digestValue(rawCredential),
		expiresAt: approval.expiresAt,
		used: false,
	};
	if (credential.used || Date.now() > Date.parse(credential.expiresAt)) {
		return cardView(runtime, { reason: "Approval credential is expired or already consumed" });
	}
	credential.used = true;
	const now = nowIso();
	approval.status = "approved";
	approval.decision = "approved";
	approval.decidedAt = now;
	approval.decidedBy = normalizeSession(sourceSession);
	approval.consumedAt = now;
	approval.consumed = true;
	approval.consumptionDigest = credential.digest;
	runtime.record.card = {
		...card,
		approval: publicApprovalView(approval),
		updatedAt: now,
	};
	persistRecord(runtime);
	auditAction(runtime, "approval-approved", sourceSession);

	if (approval.action === "cleanup") {
		const cleanup = performCleanupArtifacts(runtime, sourceSession);
		const existing = runtime.record.card;
		const previous =
			approval.previousStatus && approval.previousStatus !== "awaiting-approval"
				? approval.previousStatus
				: runtime.record.previousStatus ?? "completed";
		const evidence = [...(existing.validation?.evidence ?? [])];
		pushUnique(
			evidence,
			`Approved controlled-delivery cleanup removed Task Run artifacts: ${cleanup.removed.join(", ") || "none (already absent)"}`,
		);
		const updated = {
			...existing,
			status: previous,
			sideEffect: approval.sideEffect,
			approval: publicApprovalView(approval),
			cleanup,
			updatedAt: nowIso(),
			validation: { ...(existing.validation ?? {}), evidence },
			nextActions: [],
		};
		delete updated.reason;
		runtime.record.card = updated;
		delete runtime.record.previousStatus;
		persistRecord(runtime);
		auditAction(runtime, "cleanup:executed", sourceSession);
		notifyWaiters(runtime);
		return cardView(runtime);
	}

	if (approval.action === "run") {
		const existing = runtime.record.card;
		const evidence = [...(existing.validation?.evidence ?? [])];
		pushUnique(
			evidence,
			`Approved ${approval.sideEffect} side effect in active Pi UI; single-use credential consumed and Task Run started`,
		);
		const updated = {
			...existing,
			status: "running",
			approval: publicApprovalView(approval),
			updatedAt: nowIso(),
			validation: { ...(existing.validation ?? {}), evidence },
			nextActions: ["Use status or await to observe this Task Run"],
		};
		delete updated.reason;
		runtime.record.card = updated;
		delete runtime.record.previousStatus;
		persistRecord(runtime);
		const input = runtime.record.input ?? {};
		const taskPrompt = typeof input.task === "string" ? input.task : "";
		const prompt = input.reviewContext ? buildReviewPrompt(taskPrompt, input.reviewContext) : taskPrompt;
		startRunLoop(runtime, input, prompt);
		return cardView(runtime);
	}

	return cardView(runtime, { reason: `Unsupported approved action: ${approval.action}` });
}

async function handleReject(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "reject");
	auditAction(runtime, "reject", sourceSession);
	const card = runtime.record.card;
	const requestId =
		typeof params.requestId === "string"
			? params.requestId
			: typeof params.approvalRequestId === "string"
				? params.approvalRequestId
				: "";
	const approval = [...(runtime.record.approvals ?? [])]
		.reverse()
		.find((item) => item.requestId === requestId);
	if (!approval) {
		return cardView(runtime, { reason: "Approval request was not found for this Task Run" });
	}
	if (approval.status !== "pending") {
		return cardView(runtime, { reason: `Approval request is ${approval.status} and cannot be changed` });
	}
	if (expireApproval(approval)) {
		runtime.record.card = {
			...card,
			approval: publicApprovalView(approval),
			updatedAt: nowIso(),
		};
		persistRecord(runtime);
		auditAction(runtime, "approval-expired", sourceSession);
		return cardView(runtime, { reason: "Approval request expired before user confirmation" });
	}
	const now = nowIso();
	approval.status = "rejected";
	approval.decision = "rejected";
	approval.decidedAt = now;
	approval.decidedBy = normalizeSession(sourceSession);
	approval.reason = "User rejected approval; the action was not executed and the Task Run remains awaiting-approval";
	runtime.record.card = {
		...card,
		status: "awaiting-approval",
		approval: publicApprovalView(approval),
		reason: "User rejected approval; the action was not executed and the Task Run remains awaiting-approval",
		updatedAt: now,
	};
	persistRecord(runtime);
	auditAction(runtime, "approval-rejected", sourceSession);
	return cardView(runtime);
}

async function handlePause(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "pause");
	auditAction(runtime, "pause", sourceSession);
	const status = runtime.record.card.status;
	if (status === "suspended") return cardView(runtime);
	if (status !== "running") {
		return cardView(runtime, {
			reason: `Cannot pause ${status} Task Run; pause only applies to running Task Runs`,
		});
	}
	const runPromise = runtime.runPromise;
	if (!runPromise) {
		return cardView(runtime, { reason: "Cannot pause Task Run because no Executor is active" });
	}
	requestRuntimeControl(runtime, "pause");
	await runPromise;
	return cardView(runtime);
}

async function handleResume(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "resume");
	auditAction(runtime, "resume", sourceSession);
	const card = runtime.record.card;
	const status = card.status;
	if (status !== "suspended") {
		const reason = TERMINAL_STATUSES.has(status)
			? `Cannot resume ${status} Task Run; redoing this work requires creating a new Task Run`
			: `Cannot resume ${status} Task Run because only suspended Task Runs can be resumed`;
		return cardView(runtime, { reason });
	}
	if (runtime.runPromise) return cardView(runtime, { reason: "Task Run is already running" });

	const workspace = { ...(card.workspace ?? {}) };
	const sessionFile = workspace.sessionFile;
	const input = runtime.record.input ?? {};
	if (!sessionFile || !fs.existsSync(sessionFile) || fs.statSync(sessionFile).size <= 0) {
		return finalizeFailed(
			runtime,
			undefined,
			input,
			new Error("Cannot resume suspended Task Run: persistent Pi session file is missing or empty"),
		);
	}
	const cwd = input.cwd ?? workspace.cwd ?? process.cwd();
	const runCwd = workspace.cwd ?? input.runCwd ?? cwd;
	const model = input.model ?? card.model;
	if (!model) {
		return finalizeFailed(
			runtime,
			undefined,
			input,
			new Error("Cannot resume suspended Task Run: original model is unavailable"),
		);
	}

	const existing = runtime.record.card;
	invalidatePendingApprovals(runtime, "superseded", "Task Run was resumed; old approval is no longer valid", sourceSession);
	runtime.record.generation = (runtime.record.generation ?? 0) + 1;
	const evidence = [...(existing.validation?.evidence ?? [])];
	evidence.push("Task Run resumed from suspended state; reopening the same Pi session and Run Workspace");
	const limitations = (existing.limitations ?? []).filter(
		(entry) => !String(entry).startsWith("Task Run is suspended"),
	);
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "running",
		role: existing.role,
		model: existing.model ?? model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace: { ...workspace, strategy: workspace.strategy ?? "read-only", cwd: runCwd },
		output: existing.result?.output ?? "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: {
			validator: existing.validation?.validator ?? "minimal-read-only-v1",
			passed: false,
			evidence,
		},
		limitations,
		nextActions: ["Use status or await to observe this Task Run"],
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	const resumeInput = {
		...input,
		role: input.role ?? existing.role,
		task: input.task ?? "",
		cwd,
		runCwd,
		model,
		thinkingLevel: input.thinkingLevel,
	};
	const prompt = input.reviewContext ? buildReviewPrompt(RESUME_PROMPT, input.reviewContext) : RESUME_PROMPT;
	startRunLoop(runtime, resumeInput, prompt);
	return cardView(runtime);
}

async function handleCancel(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "cancel");
	auditAction(runtime, "cancel", sourceSession);
	const status = runtime.record.card.status;
	if (TERMINAL_STATUSES.has(status)) {
		return cardView(runtime, { reason: `Cannot cancel ${status} Task Run; it is already terminal` });
	}
	const runPromise = runtime.runPromise;
	if (status === "running" && runPromise) {
		requestRuntimeControl(runtime, "cancel");
		await runPromise;
		return cardView(runtime);
	}
	invalidatePendingApprovals(runtime, "cancelled", "Task Run was cancelled; pending approval was not granted", sourceSession);
	return finalizeTerminated(runtime, runtime.executor, runtime.record.input ?? {}, {
		kind: "cancelled",
		previousStatus: status,
	});
}

function existingRunForAction(params, scope, action) {
	if (!params.taskId && !params.runId) return undefined;
	const runtime = findRuntime(scope, params);
	if (!runtime) return notFoundCard(scope, params, action);
	const sourceSession = normalizeSession(params.sourceSession);
	auditAction(runtime, action, sourceSession);
	const status = runtime.record.card.status;
	if (status === "awaiting-approval") {
		for (const approval of runtime.record.approvals ?? []) expireApproval(approval);
		const pending = [...(runtime.record.approvals ?? [])]
			.reverse()
			.find((approval) => approval.status === "pending" && approval.action === "run");
		if (pending) return cardView(runtime);
		const previousRunApproval = [...(runtime.record.approvals ?? [])]
			.reverse()
			.find((approval) => approval.action === "run" && approval.parameters);
		if (previousRunApproval) {
			createApprovalRequest(runtime, {
				action: "run",
				sideEffect: previousRunApproval.sideEffect,
				target: previousRunApproval.target,
				summary: previousRunApproval.summary,
				impact: previousRunApproval.impact,
				parameters: previousRunApproval.parameters,
				sourceSession,
				previousStatus: "running",
			});
			return cardView(runtime);
		}
	}
	return cardView(runtime, {
		reason: `Task Run is already ${status}; old approvals cannot be reused and new work requires a new Task Run`,
	});
}

async function handleRun(params) {
	const scope = makeScope(params.cwd);
	const existing = existingRunForAction(params, scope, "run");
	if (existing) return existing;
	const runtime = createTaskRun(params, "run");
	if (
		!TERMINAL_STATUSES.has(runtime.record.card.status) &&
		runtime.record.card.status !== "awaiting-approval"
	) {
		await waitForTerminal(runtime, undefined);
	}
	return cardView(runtime);
}

async function handleReview(params) {
	const runtime = createTaskRun(params, "review");
	if (!TERMINAL_STATUSES.has(runtime.record.card.status)) {
		await waitForTerminal(runtime, undefined);
	}
	return cardView(runtime);
}

function handleStart(params) {
	const scope = makeScope(params.cwd);
	const existing = existingRunForAction(params, scope, "start");
	if (existing) return existing;
	const runtime = createTaskRun(params, "start");
	return cardView(runtime);
}

function handleStatus(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "status");
	auditAction(runtime, "status", sourceSession);
	return cardView(runtime);
}

async function handleAwait(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "await");
	if (!params.internal) auditAction(runtime, "await", sourceSession);
	const timeoutMs = parseTimeoutMs(params);
	const { timedOut } = await waitForTerminal(runtime, timeoutMs);
	return cardView(runtime, timedOut ? { timedOut: true } : {});
}

function handleList(params) {
	const scope = makeScope(params.cwd);
	const sourceSession = normalizeSession(params.sourceSession);
	const runtimes = loadScopeRuntimes(scope);
	for (const runtime of runtimes) {
		auditAction(runtime, "list", sourceSession);
	}
	const tasks = runtimes.map((runtime) => cardView(runtime));
	return {
		tasks,
		count: tasks.length,
		scope: { workspaceIdentity: scope.workspaceIdentity },
	};
}

function handleProviders(params) {
	return listRegistry({
		agentDir,
		cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd(),
		roleName: typeof params.role === "string" ? params.role : undefined,
		bundle: typeof params.bundle === "string" ? params.bundle : undefined,
		capability: params.capability,
		capabilities: params.capabilities,
	});
}

async function handleRequest(request) {
	switch (request.method) {
		case "ping":
			return { protocol: PROTOCOL_VERSION, pid: process.pid, agentDir };
		case "providers":
			return handleProviders(request.params ?? {});
		case "run":
			return await handleRun(request.params ?? {});
		case "review":
			return await handleReview(request.params ?? {});
		case "start":
			return handleStart(request.params ?? {});
		case "status":
			return handleStatus(request.params ?? {});
		case "await":
			return await handleAwait(request.params ?? {});
		case "list":
			return handleList(request.params ?? {});
		case "pause":
			return await handlePause(request.params ?? {});
		case "resume":
			return await handleResume(request.params ?? {});
		case "cancel":
			return await handleCancel(request.params ?? {});
		case "apply":
			return await handleApply(request.params ?? {});
		case "approve":
			return await handleApprove(request.params ?? {});
		case "reject":
			return await handleReject(request.params ?? {});
		case "shutdown":
			setImmediate(() => shutdown());
			return { ok: true };
		default:
			throw Object.assign(new Error(`Unknown Supervisor method: ${request.method}`), { code: "method_not_found" });
	}
}

const server = net.createServer((socket) => {
	socket.setEncoding("utf8");
	const assembler = createLineAssembler((line) => {
		if (!line.trim()) return;
		let request;
		try {
			request = JSON.parse(line);
		} catch (error) {
			socket.write(`${JSON.stringify({ type: "response", id: null, ok: false, error: { message: `Invalid JSON: ${error}` } })}\n`);
			return;
		}
		touchIdle();
		Promise.resolve()
			.then(() => handleRequest(request))
			.then((result) => {
				touchIdle();
				socket.write(`${JSON.stringify({ type: "response", id: request.id, ok: true, result })}\n`);
			})
			.catch((error) => {
				touchIdle();
				socket.write(
					`${JSON.stringify({
						type: "response",
						id: request.id,
						ok: false,
						error: { code: error?.code, message: error instanceof Error ? error.message : String(error) },
					})}\n`,
				);
			});
	});
	socket.on("error", () => {
		/* client disconnected */
	});
	socket.on("data", (chunk) => assembler.push(chunk.toString("utf-8")));
});

let shuttingDown = false;
function shutdown() {
	if (shuttingDown) return;
	shuttingDown = true;
	if (idleTimer) clearTimeout(idleTimer);
	try {
		server.close();
	} catch {
		/* ignore */
	}
	for (const cleanupPath of [socketPath, pidFile]) {
		try {
			fs.rmSync(cleanupPath, { force: true });
		} catch {
			/* ignore */
		}
	}
	process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.on("error", (error) => {
	if (error && error.code === "EADDRINUSE") {
		// Another Supervisor already owns this agent directory.
		process.exit(0);
	}
	process.stderr.write(`Supervisor listen error: ${error}\n`);
	process.exit(1);
});

server.listen(socketPath, () => {
	try {
		fs.chmodSync(socketPath, 0o600);
	} catch {
		/* best effort */
	}
	fs.writeFileSync(pidFile, `${process.pid}\n`, { encoding: "utf-8", mode: 0o600 });
	touchIdle();
});
