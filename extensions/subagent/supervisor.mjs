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
 * Ticket 11 adds persistent Recovery Evidence, verified Supervisor restart
 * observation vs. orphaned Runs (never auto-rerun), and protocol/build
 * handshake with active-Task Run protection on upgrade.
 */

import { execFileSync, spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import {
	BUILTIN_ROLES,
	collectRequestedCapabilities,
	listRegistry,
	loadRoleProfiles,
	resolveProviderSelection,
} from "./capabilities.mjs";
import {
	HARD_MAX_DELEGATION_DEPTH,
	KNOWN_RESULT_CONTRACTS,
	KNOWN_WORKSPACE_STRATEGIES,
	formatModelRef,
	getProjectConfigStatus,
	loadModelRegistry,
	loadSubagentConfig,
	modelAllowedByList,
	normalizeModelRef,
	publicConfigView,
	readConfigAudit,
	recordProjectConfigDecision,
} from "./config.mjs";
import { currentIdentity } from "./identity.mjs";
import { createLineAssembler } from "./line.mjs";
import {
	ACTIVE_STATUSES,
	KEEPALIVE_STATUSES,
	LIVE_STATUSES,
	SUCCESS_STATUSES,
	TERMINAL_STATUSES,
	isTerminalStatus,
} from "./status.mjs";
import {
	RECOVERY_EVIDENCE_VERSION,
	atomicWriteJson,
	captureProcessSnapshot,
	filePrefixEvidence,
	readBootId,
	sessionEvidence,
	sha256,
	sha256Json,
	verifyProcessSnapshot,
	verifySessionEvidence,
} from "./recovery.mjs";

const IDENTITY = currentIdentity();
const PROTOCOL_VERSION = IDENTITY.protocol;
const BUILD_ID = IDENTITY.buildId;
const ORIGINAL_PARENT_PID = Number(process.ppid);
const RECOVERY_HEARTBEAT_MS = 120;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_CONTROL_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;
const CANCEL_GRACE_MS = 5_000;
const APPROVAL_TOKEN_TTL_MS = 30_000;
const RESUME_PROMPT = "Continue the paused task from where it stopped.";

function activeTaskSummaries() {
	const seen = new Map();
	const isActiveStatus = (status) => status === "running" || status === "awaiting-approval";
	for (const runtime of tasksById.values()) {
		const status = runtime.record.card?.status;
		if (isActiveStatus(status) || activeTaskIds.has(runtime.taskId)) {
			seen.set(runtime.taskId, {
				taskId: runtime.taskId,
				runId: runtime.record.card?.runId,
				status,
			});
		}
	}
	for (const taskId of activeTaskIds) {
		if (!seen.has(taskId)) {
			const runtime = tasksById.get(taskId);
			seen.set(taskId, {
				taskId,
				runId: runtime?.record.card?.runId,
				status: runtime?.record.card?.status ?? "running",
			});
		}
	}
	// Even a not-yet-loaded persisted running Task Run must protect the old
	// Supervisor from being silently replaced during an upgrade.
	try {
		if (fs.existsSync(scopesRoot)) {
			for (const scopeEntry of fs.readdirSync(scopesRoot, { withFileTypes: true })) {
				if (!scopeEntry.isDirectory()) continue;
				const tasksDir = path.join(scopesRoot, scopeEntry.name, "tasks");
				if (!fs.existsSync(tasksDir)) continue;
				for (const taskEntry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
					if (!taskEntry.isDirectory() || seen.has(taskEntry.name)) continue;
					const file = path.join(tasksDir, taskEntry.name, "task.json");
					if (!fs.existsSync(file)) continue;
					try {
						const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
						const status = parsed?.card?.status;
						if (isActiveStatus(status)) {
							seen.set(taskEntry.name, {
								taskId: taskEntry.name,
								runId: parsed?.card?.runId,
								status,
							});
						}
					} catch {
						/* ignore unreadable persisted task state during handshake */
					}
				}
			}
		}
	} catch {
		/* best-effort protection scan */
	}
	return [...seen.values()];
}

function cancelGraceMs() {
	const raw = Number(process.env.PI_SUBAGENT_CANCEL_GRACE_MS);
	return Number.isFinite(raw) && raw >= 0 ? raw : CANCEL_GRACE_MS;
}

function defaultRunTimeoutMs() {
	const raw = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : RPC_RUN_TIMEOUT_MS;
}

function approvalTokenTtlMs() {
	const raw = Number(process.env.PI_SUBAGENT_APPROVAL_TOKEN_TTL_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : APPROVAL_TOKEN_TTL_MS;
}

function idleTimeoutMs() {
	const raw = Number(process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : IDLE_TIMEOUT_MS;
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

function hardenPrivatePermissions(rootPath) {
	if (!rootPath || !fs.existsSync(rootPath)) return;
	let stat;
	try {
		stat = fs.lstatSync(rootPath);
	} catch {
		return;
	}
	if (stat.isSymbolicLink()) return;
	if (stat.isDirectory()) {
		try {
			fs.chmodSync(rootPath, 0o700);
		} catch {
			/* best effort */
		}
		let entries = [];
		try {
			entries = fs.readdirSync(rootPath);
		} catch {
			return;
		}
		for (const entry of entries) hardenPrivatePermissions(path.join(rootPath, entry));
		return;
	}
	if (stat.isFile()) {
		const mode = (stat.mode & 0o111) !== 0 ? 0o700 : 0o600;
		try {
			fs.chmodSync(rootPath, mode);
		} catch {
			/* best effort */
		}
	}
}

function ensurePrivateDir(dirPath, root = stateDir) {
	fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
	const resolvedRoot = path.resolve(root);
	let current = path.resolve(dirPath);
	while (current === resolvedRoot || current.startsWith(`${resolvedRoot}${path.sep}`)) {
		try {
			fs.chmodSync(current, 0o700);
		} catch {
			/* best effort */
		}
		if (current === resolvedRoot) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

hardenPrivatePermissions(stateDir);

// taskId -> runtime { taskId, scope, dir, record, waiters }
const tasksById = new Map();
const activeTaskIds = new Set();

// Scheduler state: active Executors count against the per-workspace and
// per-Supervisor slots; queued Task Runs are FIFO within a workspace and
// round-robin across workspaces.
const activeRunsByTask = new Map();
const queuedByWorkspace = new Map();
const workspaceOrder = [];
let lastServedWorkspace;

let idleTimer;
function hasKeepAliveTasks() {
	for (const runtime of tasksById.values()) {
		if (KEEPALIVE_STATUSES.has(runtime.record.card?.status)) return true;
	}
	try {
		if (fs.existsSync(scopesRoot)) {
			for (const scopeEntry of fs.readdirSync(scopesRoot, { withFileTypes: true })) {
				if (!scopeEntry.isDirectory()) continue;
				const tasksDir = path.join(scopesRoot, scopeEntry.name, "tasks");
				if (!fs.existsSync(tasksDir)) continue;
				for (const taskEntry of fs.readdirSync(tasksDir, { withFileTypes: true })) {
					if (!taskEntry.isDirectory()) continue;
					const file = path.join(tasksDir, taskEntry.name, "task.json");
					if (!fs.existsSync(file)) continue;
					try {
						const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
						if (KEEPALIVE_STATUSES.has(parsed?.card?.status)) return true;
					} catch {
						/* ignore unreadable persisted task state */
					}
				}
			}
		}
	} catch {
		/* best effort keepalive scan */
	}
	return false;
}
function touchIdle() {
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	if (hasKeepAliveTasks()) return;
	idleTimer = setTimeout(() => {
		if (hasKeepAliveTasks()) {
			touchIdle();
			return;
		}
		shutdown();
	}, idleTimeoutMs());
	idleTimer.unref();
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

function parseBooleanParam(value) {
	if (typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value !== 0 : undefined;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["true", "1", "yes", "on", "enable", "enabled"].includes(normalized)) return true;
		if (["false", "0", "no", "off", "disable", "disabled"].includes(normalized)) return false;
	}
	return undefined;
}

function parseSummaryOnlyParam(params) {
	if (!params || typeof params !== "object") return false;
	const isSummaryModeString = (value) =>
		typeof value === "string" && /^(?:summary|summary[-_ ]?only|only)$/i.test(value.trim());
	for (const key of ["summaryOnly", "summary-only", "summary_only", "summaryMode", "summary_mode"]) {
		const raw = params[key];
		if (isSummaryModeString(raw)) return true;
		const parsed = parseBooleanParam(raw);
		if (parsed !== undefined) return parsed;
	}
	if (isSummaryModeString(params.retention)) return true;
	const retention = params.retention;
	if (retention && typeof retention === "object") {
		for (const key of ["summaryOnly", "summary-only", "mode", "policy"]) {
			const raw = retention[key];
			if (isSummaryModeString(raw)) return true;
			const parsed = parseBooleanParam(raw);
			if (parsed !== undefined) return parsed;
		}
	}
	if (params.summary !== undefined) {
		if (isSummaryModeString(params.summary)) return true;
		const parsed = parseBooleanParam(params.summary);
		if (parsed !== undefined) return parsed;
	}
	const modeRaw = params.retentionMode ?? params.retention_mode ?? params.mode;
	if (isSummaryModeString(modeRaw)) return true;
	return false;
}

function resolveRetentionInfo(config, params) {
	const dayMs = 24 * 60 * 60 * 1000;
	const configured = config?.retention ?? {};
	let ms = Number(configured.retentionMs ?? configured.ms);
	if (!Number.isFinite(ms) || ms < 0) {
		const days = Number(configured.retentionDays ?? configured.days);
		ms = Number.isFinite(days) && days >= 0 ? days * dayMs : 14 * dayMs;
	}
	let explicitMs;
	for (const candidate of [params?.retentionMs, params?.retention?.retentionMs, params?.retention?.ms]) {
		if (candidate === undefined || candidate === null || candidate === "") continue;
		const parsed = Number(candidate);
		if (Number.isFinite(parsed) && parsed >= 0) {
			explicitMs = parsed;
			break;
		}
	}
	let explicitDays;
	for (const candidate of [
		params?.retentionDays,
		params?.logRetentionDays,
		params?.retention?.retentionDays,
		params?.retention?.days,
	]) {
		if (candidate === undefined || candidate === null || candidate === "") continue;
		const parsed = Number(candidate);
		if (Number.isFinite(parsed) && parsed >= 0) {
			explicitDays = parsed;
			break;
		}
	}
	if (explicitMs !== undefined) ms = explicitMs;
	else if (explicitDays !== undefined) ms = explicitDays * dayMs;
	const maxRetentionDays = Number(configured.maxRetentionDays ?? configured.maxDays);
	if (Number.isFinite(maxRetentionDays) && maxRetentionDays >= 1 && ms > maxRetentionDays * dayMs) {
		ms = maxRetentionDays * dayMs;
	}
	const days = ms / dayMs;
	const explicit = explicitMs !== undefined || explicitDays !== undefined;
	return {
		policy: `${days}-day`,
		source: explicit ? "task" : "config",
		explicit,
		retentionDays: days,
		days,
		retentionMs: ms,
		defaultRetentionDays: Number.isFinite(Number(configured.defaultRetentionDays))
			? Number(configured.defaultRetentionDays)
			: 14,
		...(Number.isFinite(maxRetentionDays) && maxRetentionDays >= 1
			? { maxRetentionDays, maxDays: maxRetentionDays }
			: {}),
	};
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

function cloneJson(value) {
	return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function mergeByRef(existing, incoming) {
	const result = [];
	const seen = new Set();
	const add = (item) => {
		if (!item) return;
		const key = typeof item === "string" ? item : item.ref ?? item.sha ?? item.path ?? JSON.stringify(item);
		if (seen.has(key)) return;
		seen.add(key);
		result.push(cloneJson(item));
	};
	for (const item of existing ?? []) add(item);
	for (const item of incoming ?? []) add(item);
	return result;
}

function uniqueRefs(values) {
	const result = [];
	const seen = new Set();
	for (const value of values) {
		if (typeof value !== "string" || !value.trim()) continue;
		const trimmed = value.trim();
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function makeCard({
	taskId,
	runId,
	status,
	role,
	model,
	provider,
	providerView,
	providerSelection,
	bundle,
	capabilities,
	candidates,
	requestedProvider,
	sideEffect,
	approval,
	cleanup,
	promotion,
	resultContract,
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
	dependencies,
	artifacts,
	commits,
	references,
	createdAt,
	updatedAt,
}) {
	const timestamp = nowIso();
	const artifactList = mergeByRef([], artifacts);
	const commitList = mergeByRef([], commits);
	const dependencyList = cloneJson(dependencies) ?? [];
	const sessionFile = workspace?.sessionFile;
	const referenceList = uniqueRefs(
		[
			...(Array.isArray(references) ? references : []),
			...artifactList.map((item) => item.ref),
			...commitList.map((item) => item.ref),
		].filter((ref) => ref !== sessionFile && !(typeof ref === "string" && ref.endsWith(".jsonl"))),
	);
	const result = {
		output: output ?? "",
		references: referenceList,
		artifacts: cloneJson(artifactList),
		commits: cloneJson(commitList),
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
		...(providerView ? { providerView } : {}),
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
		...(promotion ? { promotion: cloneJson(promotion) } : {}),
		...(resultContract ? { resultContract: cloneJson(resultContract) } : {}),
		workspace,
		artifacts: artifactList,
		commits: commitList,
		references: referenceList,
		dependencies: dependencyList,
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
const OFFICE_ARTIFACT_ROLES = new Set(["author", "analyst"]);
const OFFICE_STAGED_ISOLATION = "staged-artifact-directory";
const OFFICE_ARTIFACT_VALIDATOR = "office-artifact-result-validator-v1";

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

function normalizeOfficeKey(value) {
	return String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function resolveOfficeTarget(value, cwd) {
	if (typeof value !== "string" || !value.trim()) return undefined;
	const raw = value.trim();
	return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(cwd, raw);
}

function normalizeOfficeResultContract(params, cwd) {
	const raw =
		params?.resultContract && typeof params.resultContract === "object" && !Array.isArray(params.resultContract)
			? params.resultContract
			: {};
	const contract = { ...raw };
	const taskText = typeof params?.task === "string" ? params.task : "";
	const taskTargetMatch = taskText.match(
		/\b(?:TARGET|TARGET_PATH|DESTINATION)\s*[:=]\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i,
	);
	const taskTarget = taskTargetMatch ? taskTargetMatch[1] ?? taskTargetMatch[2] ?? taskTargetMatch[3] : undefined;
	const targetRaw = pickNonEmptyString(
		params?.target,
		params?.targetPath,
		params?.destination,
		params?.outputPath,
		contract.target,
		contract.targetPath,
		contract.destination,
		contract.outputPath,
		taskTarget,
	);
	const target = resolveOfficeTarget(targetRaw, cwd);
	const artifactRaw = pickNonEmptyString(
		contract.artifact,
		contract.artifactPath,
		contract.expectedArtifact,
		contract.file,
		contract.output,
	);
	const expectedRaw = contract.artifacts ?? contract.expectedArtifacts ?? contract.files;
	const expectedArtifacts = Array.isArray(expectedRaw)
		? expectedRaw
		: expectedRaw !== undefined && expectedRaw !== null
			? [expectedRaw]
			: [];
	const invariants = [];
	if (Array.isArray(contract.invariants)) invariants.push(...contract.invariants);
	else if (contract.invariants !== undefined && contract.invariants !== null) invariants.push(contract.invariants);
	if (Array.isArray(params?.invariants)) invariants.push(...params.invariants);
	const requireNoLimitations =
		contract.requireNoLimitations === true ||
		contract.requireExact === true ||
		contract.allowLimitations === false ||
		params?.requireNoLimitations === true ||
		params?.allowLimitations === false;
	const normalizePatterns = (value) => {
		if (value === undefined || value === null) return [];
		return (Array.isArray(value) ? value : [value])
			.map((item) => (typeof item === "string" ? item.trim() : String(item ?? "").trim()))
			.filter(Boolean);
	};
	const forbiddenLimitations = normalizePatterns(contract.forbiddenLimitations ?? contract.forbidLimitations);
	const allowedLimitations = normalizePatterns(contract.allowedLimitations);
	const declaredLimitations = normalizePatterns(contract.limitations ?? contract.knownLimitations);
	return {
		...contract,
		...(target ? { target, targetPath: target } : {}),
		...(artifactRaw ? { artifact: artifactRaw } : {}),
		...(expectedArtifacts.length > 0 ? { expectedArtifacts } : {}),
		invariants,
		...(requireNoLimitations ? { requireNoLimitations: true } : {}),
		...(forbiddenLimitations.length > 0 ? { forbiddenLimitations } : {}),
		...(allowedLimitations.length > 0 ? { allowedLimitations } : {}),
		...(declaredLimitations.length > 0 ? { declaredLimitations } : {}),
	};
}

function captureTargetBaseState(target) {
	const state = {
		kind: "office-artifact",
		target: target ?? null,
		targetPath: target ?? null,
		exists: false,
		type: "missing",
		digest: null,
		sha256: null,
		size: 0,
		capturedAt: nowIso(),
	};
	if (!target) return state;
	try {
		const stat = fs.statSync(target);
		state.exists = true;
		state.type = stat.isDirectory() ? "directory" : "file";
		state.size = stat.size;
		if (stat.isFile()) {
			const hex = sha256File(target);
			state.digest = `sha256:${hex}`;
			state.sha256 = hex;
		}
	} catch {
		/* target does not exist yet */
	}
	return state;
}

function captureInputResourcesState(provider) {
	const resources = [];
	for (const resource of provider?.inputResources ?? []) {
		if (!resource || typeof resource !== "object" || !resource.path) continue;
		const entry = {
			type: resource.type ?? "file",
			...(typeof resource.label === "string" ? { label: resource.label } : {}),
			path: resource.path,
			exists: false,
			digest: null,
			size: 0,
		};
		try {
			const stat = fs.statSync(resource.path);
			entry.exists = true;
			entry.size = stat.size;
			if (stat.isFile()) entry.digest = `sha256:${sha256File(resource.path)}`;
		} catch {
			/* missing input resource is already covered by Capability Probe */
		}
		resources.push(entry);
	}
	return resources;
}

function createStagedArtifactWorkspace({ runtimeDir, runId, roleProfile, cwd, target, resultContract, provider }) {
	const stagedDir = path.join(runtimeDir, "run", "artifacts");
	fs.mkdirSync(stagedDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(stagedDir, 0o700);
	} catch {
		/* best effort */
	}
	const baseState = captureTargetBaseState(target);
	baseState.inputResources = captureInputResourcesState(provider);
	baseState.runId = runId;
	baseState.capturedAt = nowIso();

	let seed;
	if (target && baseState.exists && baseState.type === "file") {
		const resolvedCwd = path.resolve(cwd);
		const relativePath =
			target.startsWith(`${resolvedCwd}${path.sep}`) && path.relative(resolvedCwd, target)
				? path.relative(resolvedCwd, target).split(path.sep).join("/")
				: path.basename(target);
		const seedPath = path.join(stagedDir, ...relativePath.split("/"));
		try {
			fs.mkdirSync(path.dirname(seedPath), { recursive: true, mode: 0o700 });
			fs.copyFileSync(target, seedPath);
			seed = {
				path: seedPath,
				relativePath,
				digest: `sha256:${sha256File(seedPath)}`,
				size: fs.statSync(seedPath).size,
			};
			baseState.stagedSeed = seed;
		} catch {
			/* seeding is best effort; target itself is never modified */
		}
	}

	return {
		strategy: roleProfile?.workspaceStrategy ?? "isolated-write",
		cwd: stagedDir,
		isolation: OFFICE_STAGED_ISOLATION,
		stagedArtifactDir: stagedDir,
		target: target ?? null,
		targetPath: target ?? null,
		projectCwd: path.resolve(cwd),
		...(target ? { sourceCwd: path.resolve(cwd) } : {}),
		baseState,
		...(resultContract && Object.keys(resultContract).length > 0 ? { resultContract } : {}),
	};
}

function valueMatchesState(current, expected) {
	if (Boolean(current?.exists) !== Boolean(expected?.exists)) return false;
	if (!expected?.exists) return true;
	if (expected.type && current?.type && expected.type !== current.type) return false;
	return (current?.digest ?? null) === (expected?.digest ?? null);
}

function officeDiffText(currentPath, stagedPath) {
	try {
		const oldFile = currentPath && fs.existsSync(currentPath) ? currentPath : "/dev/null";
		const result = spawnSync("diff", ["-u", "--label", "current-target", "--label", "staged-artifact", oldFile, stagedPath], {
			encoding: "utf-8",
			maxBuffer: 2 * 1024 * 1024,
		});
		const text = String(result.stdout ?? "").trim();
		if (text) return text.length > 6000 ? `${text.slice(0, 6000)}\n... (diff truncated)` : text;
	} catch {
		/* fall back to digest comparison below */
	}
	return undefined;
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
	const value = typeof text === "string" ? text : "";
	const tokens = [];
	const pattern = /REVIEW\s*:\s*([A-Za-z_-]+)/gi;
	let match;
	while ((match = pattern.exec(value)) !== null) {
		tokens.push(match[1].trim().toUpperCase());
	}
	if (tokens.length === 0) return "missing";
	const decisions = new Set();
	for (const token of tokens) {
		if (/^APPROVED?$/.test(token)) decisions.add("approved");
		else if (
			/^(?:REJECT(?:ED)?|CHANGES[_-]*REQUESTED|REQUEST[_-]*CHANGES|FAIL(?:ED)?|BLOCKED)$/.test(token)
		) {
			decisions.add("rejected");
		} else {
			decisions.add("malformed");
		}
	}
	if (decisions.size > 1) return "ambiguous";
	const decision = [...decisions][0];
	if (decision === "approved" || decision === "rejected") return decision;
	return "malformed";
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
	ensurePrivateDir(dir);
	if (runtime.record.card && typeof runtime.record.card === "object") {
		if (runtime.record.pinned !== undefined) runtime.record.card.pinned = Boolean(runtime.record.pinned);
		if (runtime.record.summaryOnly !== undefined) runtime.record.card.summaryOnly = Boolean(runtime.record.summaryOnly);
		if (runtime.record.retention !== undefined) {
			runtime.record.card.retention = cloneJson(runtime.record.retention);
			if (runtime.record.retention.retentionDays !== undefined) {
				runtime.record.card.retentionDays = runtime.record.retention.retentionDays;
			}
			if (runtime.record.retention.retentionMs !== undefined) {
				runtime.record.card.retentionMs = runtime.record.retention.retentionMs;
			}
		}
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
	const status = runtime.record.card?.status;
	if (TERMINAL_STATUSES.has(status) || status === "suspended" || runtime.record.summaryPruned) {
		hardenPrivatePermissions(runtime.dir);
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
		lastControlResult: undefined,
		pendingControlSource: undefined,
		activeCredential: undefined,
		executor: undefined,
		runPromise: undefined,
		recoveryAttempted: false,
		recoveryEvidence: undefined,
		heartbeatSeq: 0,
		heartbeatTimer: undefined,
		queueEntry: undefined,
		dependencyWatchers: [],
		dependencyCheckScheduled: false,
	};
}

function recoveryEvidencePath(runtime) {
	return path.join(runtime.dir, "run", "recovery.json");
}

function readRecoveryEvidence(runtime) {
	const file = recoveryEvidencePath(runtime);
	if (!fs.existsSync(file)) return undefined;
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8"));
	} catch {
		return undefined;
	}
}

function stopRecoveryHeartbeat(runtime) {
	if (runtime.heartbeatTimer) {
		clearInterval(runtime.heartbeatTimer);
		runtime.heartbeatTimer = undefined;
	}
}

function writeRuntimeRecovery(runtime, exec, extra = {}) {
	if (!exec || typeof exec.getRecoverySnapshot !== "function") return undefined;
	const snapshot = exec.getRecoverySnapshot();
	if (!snapshot || !snapshot.process || !snapshot.events) return undefined;
	const previous = runtime.recoveryEvidence ?? readRecoveryEvidence(runtime) ?? {};
	const now = nowIso();
	const phase = extra.phase ?? previous.phase ?? "running";
	runtime.heartbeatSeq = Math.max(Number(runtime.heartbeatSeq) || 0, Number(previous.heartbeat?.seq) || 0) + 1;
	const evidence = {
		version: RECOVERY_EVIDENCE_VERSION,
		taskId: runtime.taskId,
		runId: runtime.record.card?.runId,
		executorId: snapshot.executorId,
		phase,
		createdAt: previous.createdAt ?? now,
		updatedAt: now,
		launch: snapshot.launch,
		process: snapshot.process,
		session: snapshot.session ?? previous.session,
		events: snapshot.events,
		heartbeat: {
			seq: runtime.heartbeatSeq,
			at: now,
			phase,
			logBytes: snapshot.events.bytes,
			logSha256: snapshot.events.sha256,
		},
		timeout: extra.timeout ?? previous.timeout,
		finalResult:
			extra.finalResult !== undefined ? extra.finalResult : previous.finalResult === undefined ? null : previous.finalResult,
	};
	runtime.recoveryEvidence = evidence;
	atomicWriteJson(recoveryEvidencePath(runtime), evidence);
	return evidence;
}

function startRecoveryHeartbeat(runtime, exec) {
	stopRecoveryHeartbeat(runtime);
	runtime.heartbeatTimer = setInterval(() => {
		if (runtime.executor !== exec) return;
		try {
			writeRuntimeRecovery(runtime, exec);
		} catch {
			/* heartbeat persistence is best effort while running */
		}
	}, RECOVERY_HEARTBEAT_MS);
	runtime.heartbeatTimer.unref?.();
}

function persistTerminalRecovery(runtime, exec, card) {
	if (!exec) return;
	try {
		writeRuntimeRecovery(runtime, exec, {
			phase: card.status,
			finalResult: {
				status: card.status,
				output: card.result?.output ?? "",
				reason: card.reason,
				validationPassed: card.validation?.passed ?? false,
				completedAt: card.updatedAt ?? nowIso(),
			},
		});
	} catch {
		/* final-result recovery data is best effort */
	}
}

function verifyRecoveryEvidence(runtime, evidence, input) {
	const reasons = [];
	if (!evidence || typeof evidence !== "object") {
		reasons.push("Recovery Evidence file is missing or unreadable");
		return { ok: false, reasons, evidence };
	}
	const card = runtime.record.card ?? {};
	if (evidence.version !== RECOVERY_EVIDENCE_VERSION) {
		reasons.push(`Unsupported Recovery Evidence version: ${evidence.version}`);
	}
	if (evidence.taskId !== runtime.taskId) {
		reasons.push("Recovery Evidence task identity does not match the Task Run");
	}
	if (evidence.runId !== card.runId) {
		reasons.push("Recovery Evidence run identity does not match the Task Run");
	}
	if (evidence.finalResult) {
		reasons.push("Recovery Evidence already contains a final result for a non-terminal Task Run");
	}

	const launch = evidence.launch;
	if (!launch || typeof launch !== "object") {
		reasons.push("Recovery Evidence has no launch summary");
	} else {
		const args = Array.isArray(launch.args) ? launch.args : [];
		if (typeof launch.command !== "string" || !launch.command) {
			reasons.push("Launch summary is missing the Executor command");
		}
		if (launch.argsSha256 !== sha256Json([launch.command, ...args])) {
			reasons.push("Launch summary argument digest is inconsistent");
		}
		if (launch.runId !== card.runId) {
			reasons.push("Launch summary run identity does not match the Task Run");
		}
		if (!args.some((part) => String(part).includes(String(card.runId)))) {
			reasons.push("Launch summary arguments do not bind the Task Run session identity");
		}
		if (launch.promptPath && !args.some((part) => String(part).includes(String(launch.promptPath)))) {
			reasons.push("Launch summary arguments do not bind the role prompt resource");
		}
		const expectedCwd = resolveWorkspaceIdentity(card.workspace?.cwd ?? input?.cwd ?? process.cwd());
		if (launch.cwd && path.resolve(String(launch.cwd)) !== expectedCwd) {
			reasons.push("Launch summary working directory does not match the Task Run");
		}
		if (card.role && launch.role && launch.role !== card.role) {
			reasons.push("Launch summary Role Profile does not match the Task Run");
		}
		const expectedModel = card.model ?? input?.model;
		if (
			expectedModel &&
			launch.model &&
			(launch.model.provider !== expectedModel.provider || launch.model.id !== expectedModel.id)
		) {
			reasons.push("Launch summary model does not match the Task Run");
		}
		if (!launch.inputFifo || !fs.existsSync(launch.inputFifo)) {
			reasons.push("Launch summary input FIFO is missing");
		}
		if (!launch.stderrLog) {
			reasons.push("Launch summary has no stderr evidence path");
		}
	}

	const processResult = verifyProcessSnapshot(evidence.process);
	if (!processResult.ok) {
		reasons.push(processResult.reason);
	}

	const sessionResult = verifySessionEvidence(evidence.session, launch?.sessionId ?? evidence.session?.id);
	if (!sessionResult.ok) {
		reasons.push(sessionResult.reason);
	} else {
		const sessionPath = path.resolve(String(evidence.session.file ?? ""));
		const runDir = path.resolve(path.join(runtime.dir, "run"));
		if (!sessionPath.startsWith(`${runDir}${path.sep}`)) {
			reasons.push("Recovery Evidence session path is outside the Run Workspace evidence directory");
		}
	}

	const heartbeat = evidence.heartbeat;
	if (!heartbeat || typeof heartbeat !== "object") {
		reasons.push("Recovery Evidence has no heartbeat");
	} else {
		if (!Number.isInteger(heartbeat.seq) || heartbeat.seq < 1) {
			reasons.push("Recovery Evidence heartbeat sequence is invalid");
		}
		const heartbeatTime = Date.parse(heartbeat.at);
		if (!Number.isFinite(heartbeatTime)) {
			reasons.push("Recovery Evidence heartbeat timestamp is invalid");
		} else {
			const started = Date.parse(launch?.startedAt);
			if (Number.isFinite(started) && heartbeatTime < started) {
				reasons.push("Recovery Evidence heartbeat predates the launch summary");
			}
			if (heartbeatTime > Date.now() + 5_000) {
				reasons.push("Recovery Evidence heartbeat is in the future");
			}
		}
		if (!heartbeat.phase) {
			reasons.push("Recovery Evidence heartbeat has no phase");
		}
		if (heartbeat.logBytes !== evidence.events?.bytes || heartbeat.logSha256 !== evidence.events?.sha256) {
			reasons.push("Recovery Evidence heartbeat and event log evidence disagree");
		}
	}

	const events = evidence.events;
	if (!events || typeof events !== "object" || !events.logPath) {
		reasons.push("Recovery Evidence has no event log evidence");
	} else {
		const logPath = path.resolve(String(events.logPath));
		const runDir = path.resolve(path.join(runtime.dir, "run"));
		if (!logPath.startsWith(`${runDir}${path.sep}`)) {
			reasons.push("Recovery Evidence event log path is outside the Run Workspace evidence directory");
		} else {
			const prefix = filePrefixEvidence(events.logPath, events.bytes);
			if (!prefix.ok) {
				reasons.push(prefix.reason);
			} else if (prefix.sha256 !== events.sha256) {
				reasons.push("Event log prefix digest does not match Recovery Evidence");
			} else {
				const lines = prefix.prefixText.split("\n").filter((line) => line.trim());
				for (const line of lines) {
					try {
						JSON.parse(line);
					} catch {
						reasons.push("Event log contains invalid JSON before the recorded offset");
						break;
					}
				}
				if (Number.isFinite(Number(events.lineCount)) && lines.length < Number(events.lineCount)) {
					reasons.push("Event log line count is less than recorded Recovery Evidence");
				}
			}
		}
	}

	return { ok: reasons.length === 0, reasons, evidence };
}

function markRuntimeOrphaned(runtime, reasons, sourceSession = "supervisor-recovery") {
	const existing = runtime.record.card ?? {};
	const timestamp = nowIso();
	const evidence = [...(existing.validation?.evidence ?? [])];
	evidence.push("Recovery Evidence verification failed after Supervisor restart:");
	for (const reason of reasons) evidence.push(`- ${reason}`);
	evidence.push("Task Run marked orphaned without rerunning its Executor or submitting a duplicate prompt");
	const limitations = [...(existing.limitations ?? [])];
	pushUnique(limitations, "Task Run is orphaned; it was not rerun automatically");
	runtime.record.card = makeCard({
		taskId: existing.taskId ?? runtime.taskId,
		runId: existing.runId,
		status: "orphaned",
		role: existing.role,
		model: existing.model,
		provider: existing.provider,
		providerView: existing.providerView,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		validation: { validator: "recovery-evidence-v1", passed: false, evidence },
		limitations,
		nextActions: [
			"Use cancel to explicitly close the orphaned Task Run or create a new Task Run; automatic retry is disabled",
		],
		reason: `Orphaned Run after Supervisor restart: Recovery Evidence could not be verified: ${reasons.join("; ")}`,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	runtime.record.audit.push({
		action: "orphaned",
		sessionId: normalizeSession(sourceSession),
		timestamp,
	});
	persistRecord(runtime);
	try {
		const outcomeFile = path.join(runtime.dir, "run", "recovery-outcome.json");
		atomicWriteJson(outcomeFile, {
			taskId: runtime.taskId,
			runId: existing.runId,
			status: "orphaned",
			verified: false,
			reasons,
			at: timestamp,
		});
	} catch {
		/* outcome evidence is best effort */
	}
	notifyWaiters(runtime);
}

function recoverRuntimeIfNeeded(runtime, sourceSession = "supervisor-recovery") {
	if (runtime.recoveryAttempted) return;
	const card = runtime.record.card ?? {};
	if (card.status !== "running") return;
	runtime.recoveryAttempted = true;
	const evidence = readRecoveryEvidence(runtime);
	const verification = verifyRecoveryEvidence(runtime, evidence, runtime.record.input ?? {});
	if (!verification.ok) {
		markRuntimeOrphaned(runtime, verification.reasons, sourceSession);
		return;
	}
	try {
		runtime.recoveryEvidence = verification.evidence;
		runtime.heartbeatSeq = Number(verification.evidence.heartbeat?.seq) || 0;
		attachRecoveredRun(runtime, verification.evidence);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		markRuntimeOrphaned(runtime, [`Recovered Executor could not be reattached: ${reason}`], sourceSession);
	}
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
		card: parsed.card
			? {
					...parsed.card,
					...(parsed.card.providerView || !parsed.card.providerDescriptor
						? {}
						: { providerView: parsed.card.providerDescriptor }),
				}
			: {},
		audit: Array.isArray(parsed.audit) ? parsed.audit : [],
		approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
		generation: Number.isInteger(parsed.generation) ? parsed.generation : 0,
		...(parsed.previousStatus ? { previousStatus: parsed.previousStatus } : {}),
		...(parsed.cleanup ? { cleanup: parsed.cleanup } : {}),
		...(parsed.pinned !== undefined || parsed.card?.pinned !== undefined
			? { pinned: Boolean(parsed.pinned ?? parsed.card?.pinned) }
			: {}),
		...(parsed.summaryOnly !== undefined || parsed.card?.summaryOnly !== undefined
			? { summaryOnly: Boolean(parsed.summaryOnly ?? parsed.card?.summaryOnly) }
			: {}),
		...(parsed.retention !== undefined || parsed.card?.retention !== undefined
			? { retention: cloneJson(parsed.retention ?? parsed.card?.retention) }
			: {}),
		...(parsed.summaryPruned ? { summaryPruned: true } : {}),
	};
	const runtime = makeRuntime(scope, taskId, dir, record);
	tasksById.set(taskId, runtime);
	recoverRuntimeIfNeeded(runtime);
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
	const retentionInfo = runtime.record.retention ?? card.retention;
	return {
		...card,
		pinned: Boolean(runtime.record.pinned ?? card.pinned),
		summaryOnly: Boolean(runtime.record.summaryOnly ?? card.summaryOnly),
		...(retentionInfo ? { retention: cloneJson(retentionInfo) } : {}),
		...(retentionInfo?.retentionDays !== undefined ? { retentionDays: retentionInfo.retentionDays } : {}),
		...(retentionInfo?.retentionMs !== undefined ? { retentionMs: retentionInfo.retentionMs } : {}),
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
		...(card.resultContract ? { resultContract: cloneJson(card.resultContract) } : {}),
		...(card.promotion ? { promotion: cloneJson(card.promotion) } : {}),
		workspace: { ...(card.workspace ?? {}) },
		result: {
			...(card.result ?? {}),
			references: [...(card.result?.references ?? [])].filter(
				(ref) => ref !== card.workspace?.sessionFile && !String(ref).endsWith(".jsonl"),
			),
			artifacts: cloneJson(card.result?.artifacts ?? card.artifacts ?? []) ?? [],
			commits: cloneJson(card.result?.commits ?? card.commits ?? []) ?? [],
		},
		artifacts: cloneJson(card.artifacts ?? card.result?.artifacts ?? []) ?? [],
		commits: cloneJson(card.commits ?? card.result?.commits ?? []) ?? [],
		references: [...(card.references ?? card.result?.references ?? [])].filter(
			(ref) => ref !== card.workspace?.sessionFile && !String(ref).endsWith(".jsonl"),
		),
		dependencies: cloneJson(card.dependencies ?? []) ?? [],
		validation: {
			...(card.validation ?? {}),
			evidence: [...(card.validation?.evidence ?? [])],
		},
		limitations: [...(card.limitations ?? [])],
		nextActions: [...(card.nextActions ?? [])],
		audit: [...runtime.record.audit, ...readReadAudit(runtime)]
			.map((entry) => ({ ...entry }))
			.sort((a, b) => String(a.timestamp ?? "").localeCompare(String(b.timestamp ?? ""))),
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
	};
	for (const key of ["decidedAt", "decidedBy", "consumedAt", "consumed", "consumptionDigest", "reason", "decision"]) {
		if (approval[key] !== undefined) view[key] = approval[key];
	}
	return view;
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

const uiGrants = new Map();

function readProcParentPid(pid) {
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
		const close = raw.lastIndexOf(")");
		if (close === -1) return undefined;
		const fields = raw.slice(close + 2).trim().split(/\s+/);
		const ppid = Number(fields[1]);
		return Number.isInteger(ppid) && ppid > 0 ? ppid : undefined;
	} catch {
		return undefined;
	}
}

function processIsAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error?.code === "EPERM";
	}
}

function isProcessDescendant(pid, ancestorPid) {
	if (!Number.isInteger(pid) || !Number.isInteger(ancestorPid)) return false;
	let current = pid;
	for (let depth = 0; depth < 128 && current > 1; depth++) {
		if (current === ancestorPid) return true;
		const parent = readProcParentPid(current);
		if (!parent || parent === current) break;
		current = parent;
	}
	return false;
}

function isActiveExecutorProcess(pid) {
	for (const runtime of tasksById.values()) {
		const execPid = Number(runtime.executor?.pid ?? runtime.executor?.pid);
		if (!Number.isInteger(execPid) || execPid <= 1) continue;
		if (pid === execPid || isProcessDescendant(pid, execPid)) return true;
	}
	return false;
}

function resolvePeerPid(socket) {
	try {
		const fd = socket?._handle?.fd;
		if (!Number.isInteger(fd)) return undefined;
		const link = fs.readlinkSync(`/proc/self/fd/${fd}`);
		const matchInode = /^socket:\[(\d+)\]$/.exec(link);
		if (!matchInode) return undefined;
		const serverInode = matchInode[1];
		const output = execFileSync("ss", ["-xap"], { encoding: "utf-8", timeout: 1000 });
		let peerInode;
		for (const line of output.split("\n")) {
			if (!line.includes("ESTAB")) continue;
			const match = /\s(\d+)\s+\*\s+(\d+)\s+users:/.exec(line);
			if (match && match[1] === serverInode) {
				peerInode = match[2];
				break;
			}
		}
		if (!peerInode) return undefined;
		const target = `socket:[${peerInode}]`;
		for (const entry of fs.readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			const pid = Number(entry);
			let fds = [];
			try {
				fds = fs.readdirSync(`/proc/${pid}/fd`);
			} catch {
				continue;
			}
			for (const fdName of fds) {
				try {
					if (fs.readlinkSync(`/proc/${pid}/fd/${fdName}`) === target) return pid;
				} catch {
					/* process may exit while scanning */
				}
			}
		}
	} catch {
		/* peer pid resolution is best-effort; grants still require a secret nonce */
	}
	return undefined;
}

function readProcCmdlineParts(pid) {
	try {
		const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
		return raw
			.toString("utf-8")
			.split("\0")
			.filter(Boolean);
	} catch {
		return [];
	}
}

function isPiClientProcess(pid) {
	const parts = readProcCmdlineParts(pid);
	if (parts.length === 0) return false;
	const piEntry = process.env.PI_SUBAGENT_PI_ENTRY;
	if (piEntry && parts.some((part) => part === piEntry || part.includes(piEntry))) return true;
	return parts.some((part) => {
		const base = path.basename(String(part)).toLowerCase();
		return (
			base === "pi" ||
			base === "pi.exe" ||
			base.startsWith("pi-") ||
			String(part).includes("pi-coding-agent")
		);
	});
}

function authorizeApprovalCaller(pid, socket, { allowUiClient = false } = {}) {
	if (!Number.isInteger(pid) || pid <= 1 || !processIsAlive(pid)) {
		return { ok: false, reason: "Caller process identity is not alive or invalid" };
	}
	if (pid === process.pid || isProcessDescendant(pid, process.pid) || isActiveExecutorProcess(pid)) {
		return { ok: false, reason: "Executor/child descendants cannot approve or reject controlled actions" };
	}
	const peerPid = resolvePeerPid(socket);
	if (peerPid && peerPid !== pid) {
		return { ok: false, reason: "Declared caller PID does not match the IPC peer process" };
	}
	if (allowUiClient) {
		const isOriginalParent = Number.isInteger(ORIGINAL_PARENT_PID) && pid === ORIGINAL_PARENT_PID;
		if (!isOriginalParent && !isPiClientProcess(pid)) {
			return { ok: false, reason: "Caller is not an active parent Pi UI process" };
		}
	}
	return { ok: true, peerPid };
}

function registerUiGrant(params, request, socket) {
	const nonce = typeof params.uiGrant === "string" ? params.uiGrant : "";
	if (nonce.length < 32) {
		throw Object.assign(new Error("UI approval grant requires a high-entropy nonce"), {
			code: "approval_caller_unauthorized",
		});
	}
	const declaredPid = Number(params.clientPid ?? request?.clientPid);
	const auth = authorizeApprovalCaller(declaredPid, socket, { allowUiClient: true });
	if (!auth.ok) {
		throw Object.assign(new Error(`UI approval grant rejected: ${auth.reason}`), {
			code: "approval_caller_unauthorized",
		});
	}
	const now = Date.now();
	for (const [key, grant] of uiGrants) {
		if (grant.expiresAt <= now || grant.used) uiGrants.delete(key);
	}
	const digest = crypto.createHash("sha256").update(nonce).digest("hex");
	uiGrants.set(digest, {
		clientPid: declaredPid,
		sourceSession: normalizeSession(params.sourceSession),
		expiresAt: now + 60_000,
		used: false,
	});
	return { ok: true, expiresAt: new Date(now + 60_000).toISOString() };
}

function verifyAndConsumeUiGrant(params, request, socket) {
	const nonce = typeof params.uiGrant === "string" ? params.uiGrant : "";
	if (nonce.length < 32) {
		throw Object.assign(new Error("Approving or rejecting requires an active parent Pi UI session grant"), {
			code: "approval_caller_unauthorized",
		});
	}
	const digest = crypto.createHash("sha256").update(nonce).digest("hex");
	const grant = uiGrants.get(digest);
	if (!grant || grant.used || grant.expiresAt <= Date.now()) {
		throw Object.assign(new Error("UI approval grant is missing, expired, or already consumed"), {
			code: "approval_caller_unauthorized",
		});
	}
	const declaredPid = Number(request?.clientPid ?? grant.clientPid);
	if (declaredPid !== grant.clientPid) {
		throw Object.assign(new Error("UI approval grant is bound to a different caller process"), {
			code: "approval_caller_unauthorized",
		});
	}
	const auth = authorizeApprovalCaller(grant.clientPid, socket, { allowUiClient: true });
	if (!auth.ok) {
		throw Object.assign(new Error(`UI approval caller rejected: ${auth.reason}`), {
			code: "approval_caller_unauthorized",
		});
	}
	if (normalizeSession(params.sourceSession) !== grant.sourceSession) {
		throw Object.assign(new Error("UI approval grant is bound to a different parent session"), {
			code: "approval_caller_unauthorized",
		});
	}
	grant.used = true;
	uiGrants.delete(digest);
	return { ok: true, clientPid: grant.clientPid, sourceSession: grant.sourceSession };
}

function mintApprovalCredential(runtime, approval) {
	const secret = crypto.randomBytes(32).toString("hex");
	const credential = {
		secret,
		digest: digestValue(secret),
		consumed: false,
		expiresAt: Date.now() + approvalTokenTtlMs(),
		binding: {
			taskId: runtime.taskId,
			runId: approval.runId,
			generation: approval.generation ?? runtime.record.generation ?? 0,
			requestId: approval.requestId,
			action: approval.action,
			sideEffect: approval.sideEffect,
			target: approval.target,
			parametersDigest: approval.parametersDigest,
		},
	};
	runtime.activeCredential = credential;
	return credential;
}

function consumeApprovalCredential(runtime, approval, credential, sourceSession, expected = {}) {
	if (!credential || credential.consumed === true) {
		return { ok: false, reason: "Single-use approval credential was already consumed or is missing" };
	}
	if (Date.now() > credential.expiresAt) {
		credential.consumed = true;
		delete credential.secret;
		if (runtime.activeCredential === credential) runtime.activeCredential = undefined;
		return { ok: false, reason: "Single-use approval credential expired before execution" };
	}
	if (!credential.secret || digestValue(credential.secret) !== credential.digest) {
		return { ok: false, reason: "Single-use approval credential digest verification failed" };
	}
	const card = runtime.record.card ?? {};
	const binding = credential.binding;
	const expectedBinding = {
		taskId: runtime.taskId,
		runId: approval.runId,
		generation: approval.generation ?? runtime.record.generation ?? 0,
		requestId: approval.requestId,
		action: approval.action,
		sideEffect: approval.sideEffect,
		target: approval.target,
		parametersDigest: approval.parametersDigest,
	};
	if (
		digestValue(binding) !== digestValue(expectedBinding) ||
		card.runId !== approval.runId ||
		(approval.generation ?? 0) !== (runtime.record.generation ?? 0) ||
		approval.sideEffect !== card.sideEffect ||
		(approval.parameters && digestValue(approval.parameters) !== approval.parametersDigest) ||
		(expected.action && expected.action !== approval.action) ||
		(expected.target !== undefined && expected.target !== approval.target) ||
		(expected.parametersDigest && expected.parametersDigest !== approval.parametersDigest)
	) {
		return { ok: false, reason: "Single-use approval credential binding no longer matches Task Run/action/target/parameters" };
	}
	credential.consumed = true;
	const digest = credential.digest;
	delete credential.secret;
	if (runtime.activeCredential === credential) runtime.activeCredential = undefined;
	const now = nowIso();
	approval.status = "approved";
	approval.decision = "approved";
	approval.decidedAt = now;
	approval.decidedBy = normalizeSession(sourceSession);
	approval.consumedAt = now;
	approval.consumed = true;
	approval.consumptionDigest = digest;
	runtime.record.card = {
		...card,
		approval: publicApprovalView(approval),
		updatedAt: now,
	};
	persistRecord(runtime);
	auditAction(runtime, "approval-approved", sourceSession);
	return { ok: true, digest };
}

function verifyConsumedApprovalCredential(runtime, approval, credential, expected = {}) {
	const card = runtime.record.card ?? {};
	if (!credential || credential.consumed !== true || credential.secret !== undefined) {
		return { ok: false, reason: "Single-use approval credential was not consumed at the side-effect boundary" };
	}
	if (!approval.consumed || approval.consumptionDigest !== credential.digest) {
		return { ok: false, reason: "Approval credential consumption digest does not match this action" };
	}
	const binding = credential.binding;
	const required = {
		taskId: runtime.taskId,
		runId: card.runId,
		generation: runtime.record.generation ?? 0,
		requestId: approval.requestId,
		action: expected.action ?? approval.action,
		sideEffect: expected.sideEffect ?? approval.sideEffect,
		target: expected.target !== undefined ? expected.target : approval.target,
		parametersDigest: expected.parametersDigest ?? approval.parametersDigest,
	};
	if (digestValue(binding) !== digestValue(required)) {
		return { ok: false, reason: "Approval credential is bound to different Task Run/action/target/parameters" };
	}
	return { ok: true, digest: credential.digest };
}

function auditAction(runtime, action, sourceSession) {
	runtime.record.audit.push({
		action,
		sessionId: normalizeSession(sourceSession),
		timestamp: nowIso(),
	});
	persistRecord(runtime);
}

function readAuditPath(runtime) {
	return path.join(runtime.dir, "read-audit.jsonl");
}

function appendReadAudit(runtime, action, sourceSession) {
	try {
		if (!fs.existsSync(runtime.dir)) return;
		const entry = {
			action,
			sessionId: normalizeSession(sourceSession),
			timestamp: nowIso(),
			scope: "read",
		};
		fs.appendFileSync(readAuditPath(runtime), `${JSON.stringify(entry)}\n`, {
			encoding: "utf-8",
			mode: 0o600,
		});
	} catch {
		/* lightweight read audit is best effort and must not mutate task.json */
	}
}

function readReadAudit(runtime) {
	const file = readAuditPath(runtime);
	if (!fs.existsSync(file)) return [];
	try {
		const lines = fs
			.readFileSync(file, "utf-8")
			.split("\n")
			.filter((line) => line.trim());
		const entries = [];
		for (const line of lines.slice(-200)) {
			try {
				const parsed = JSON.parse(line);
				if (parsed && typeof parsed === "object") {
					delete parsed.scope;
					entries.push(parsed);
				}
			} catch {
				/* ignore malformed audit line */
			}
		}
		return entries;
	} catch {
		return [];
	}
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
	recoveredEvidence,
	delegationDepth,
	taskId,
}) {
	const recovered = Boolean(recoveredEvidence);
	let executorId;
	let inputFifoPath;
	let stdoutLogPath;
	let stderrLogPath;
	let inputFd;
	let proc;
	let pid;
	let pgid;
	let launch;
	let processSnapshot;
	let promptPath;

	if (recovered) {
		launch = { ...(recoveredEvidence.launch ?? {}) };
		processSnapshot = { ...(recoveredEvidence.process ?? {}) };
		executorId = recoveredEvidence.executorId ?? launch.executorId;
		inputFifoPath = launch.inputFifo;
		stdoutLogPath = recoveredEvidence.events?.logPath;
		stderrLogPath = launch.stderrLog;
		pid = Number(processSnapshot.pid);
		pgid = Number(processSnapshot.pgid) || pid;
		if (!inputFifoPath || !fs.existsSync(inputFifoPath)) {
			throw new Error("Recovery Evidence is missing the Executor input FIFO");
		}
		if (!stdoutLogPath || !fs.existsSync(stdoutLogPath)) {
			throw new Error("Recovery Evidence is missing the Executor event log");
		}
		inputFd = fs.openSync(inputFifoPath, fs.constants.O_RDWR);
	} else {
		promptPath = path.join(runDir, "role-prompt.md");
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

		executorId = `${runId}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
		inputFifoPath = path.join(runDir, `executor-${executorId}.fifo`);
		stdoutLogPath = path.join(runDir, `executor-${executorId}.stdout.log`);
		stderrLogPath = path.join(runDir, `executor-${executorId}.stderr.log`);
		try {
			fs.rmSync(inputFifoPath, { force: true });
		} catch {
			/* ignore */
		}
		execFileSync("mkfifo", ["-m", "600", inputFifoPath], { stdio: "ignore" });
		fs.writeFileSync(stdoutLogPath, "", { encoding: "utf-8", mode: 0o600 });
		fs.writeFileSync(stderrLogPath, "", { encoding: "utf-8", mode: 0o600 });
		inputFd = fs.openSync(inputFifoPath, fs.constants.O_RDWR);
		const stdoutFd = fs.openSync(stdoutLogPath, "a", 0o600);
		const stderrFd = fs.openSync(stderrLogPath, "a", 0o600);

		const invocation = getPiInvocation(args);
		const childEnv = { ...process.env, PI_CODING_AGENT_DIR: runAgentDir };
		if (Number.isFinite(delegationDepth)) {
			childEnv.PI_SUBAGENT_DELEGATION_DEPTH = String(delegationDepth);
		}
		if (typeof taskId === "string" && taskId) childEnv.PI_SUBAGENT_TASK_ID = taskId;
		proc = spawn(invocation.command, invocation.args, {
			cwd,
			shell: false,
			detached: processGroupsEnabled(),
			stdio: [inputFd, stdoutFd, stderrFd],
			env: childEnv,
		});
		try {
			fs.closeSync(stdoutFd);
			fs.closeSync(stderrFd);
		} catch {
			/* child inherited the descriptors */
		}
		pid = proc.pid;
		processSnapshot = captureProcessSnapshot(pid, [invocation.command, ...invocation.args]);
		if (!processSnapshot) {
			processSnapshot = {
				pid,
				pgid: pid,
				bootId: readBootId(),
				cmdline: [invocation.command, ...invocation.args],
				cmdlineSha256: sha256Json([invocation.command, ...invocation.args]),
				cwd: resolveWorkspaceIdentity(cwd),
			};
		}
		pgid = processSnapshot.pgid ?? pid;
		launch = {
			executorId,
			command: invocation.command,
			args: invocation.args,
			argsSha256: sha256Json([invocation.command, ...invocation.args]),
			cwd: resolveWorkspaceIdentity(cwd),
			runId,
			role: roleProfile?.name ?? null,
			model: { provider: model.provider, id: model.id },
			sessionId: undefined,
			startedAt: nowIso(),
			inputFifo: inputFifoPath,
			stderrLog: stderrLogPath,
			promptPath,
		};
	}

	let resolveClose;
	const closePromise = new Promise((resolve) => {
		resolveClose = resolve;
	});

	let spawnError;
	let closed = false;
	let closeInfo;
	let actualModel = recovered
		? { ...(launch.model ?? { provider: model?.provider ?? "unknown", id: model?.id ?? "unknown" }) }
		: { provider: model.provider, id: model.id };
	let sessionFile = recovered ? (recoveredEvidence.session?.file ?? existingSessionFile) : existingSessionFile;
	let sessionId = recovered ? (recoveredEvidence.session?.id ?? launch.sessionId) : undefined;
	let lastAssistantError;
	let streamText = "";
	let accumulatedText = "";
	const historicalEvents = [];
	let collectingHistory = recovered;
	let consumedLineBytes = recovered ? Number(recoveredEvidence.events?.bytes ?? 0) : 0;
	let linesProcessed = 0;
	let lastRecordType;
	let totalTokens = 0;
	let assistantTurns = 0;

	let nextCommandId = 1;
	const commandPrefix = `cmd-${process.pid}-${recovered ? "r" : "n"}-${Date.now().toString(36)}-`;
	const pendingResponses = new Map();
	const eventWaiters = new Set();

	const emitEvent = (event) => {
		if (collectingHistory) historicalEvents.push(event);
		for (const waiter of [...eventWaiters]) waiter(event);
	};

	const handleRecord = (record) => {
		lastRecordType = record?.type;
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
			assistantTurns++;
			const usage = record.message.usage ?? record.message.usageMetadata;
			if (usage && typeof usage === "object") {
				const direct = Number(usage.totalTokens ?? usage.total_tokens ?? usage.total);
				const inputTokens = Number(
					usage.input ?? usage.inputTokens ?? usage.promptTokens ?? usage.prompt_tokens ?? 0,
				);
				const outputTokens = Number(
					usage.output ?? usage.outputTokens ?? usage.completionTokens ?? usage.completion_tokens ?? 0,
				);
				const tokens = Number.isFinite(direct)
					? direct
					: (Number.isFinite(inputTokens) ? inputTokens : 0) +
						(Number.isFinite(outputTokens) ? outputTokens : 0);
				if (Number.isFinite(tokens) && tokens > 0) totalTokens += tokens;
			}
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
	};

	const pumpLog = () => {
		if (!stdoutLogPath || !fs.existsSync(stdoutLogPath)) return;
		let stat;
		try {
			stat = fs.statSync(stdoutLogPath);
		} catch {
			return;
		}
		if (stat.size <= consumedLineBytes) return;
		let raw;
		try {
			raw = fs.readFileSync(stdoutLogPath);
		} catch {
			return;
		}
		if (raw.length <= consumedLineBytes) return;
		let searchFrom = consumedLineBytes;
		let lineStart = consumedLineBytes;
		let newline;
		while ((newline = raw.indexOf(0x0a, searchFrom)) !== -1) {
			const line = raw.subarray(lineStart, newline).toString("utf-8").replace(/\r$/, "");
			if (line.trim()) {
				linesProcessed++;
				try {
					handleRecord(JSON.parse(line));
				} catch {
					/* ignore invalid log lines */
				}
			}
			lineStart = newline + 1;
			searchFrom = lineStart;
		}
		if (lineStart > consumedLineBytes) consumedLineBytes = lineStart;
	};

	if (recovered) {
		pumpLog();
		collectingHistory = false;
	} else {
		pumpLog();
	}

	const tailTimer = setInterval(() => {
		try {
			pumpLog();
		} catch {
			/* tailing is best effort */
		}
	}, 20);
	tailTimer.unref?.();

	const writeRawLine = (payload) => {
		if (spawnError) throw spawnError;
		if (closed) throw new Error("Pi RPC child is closed");
		const buffer = Buffer.from(`${JSON.stringify(payload)}\n`, "utf-8");
		let offset = 0;
		const busyDeadline = Date.now() + 2_000;
		while (offset < buffer.length) {
			try {
				offset += fs.writeSync(inputFd, buffer, offset, buffer.length - offset);
			} catch (error) {
				if ((error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") && Date.now() < busyDeadline) {
					const sleeper = new Int32Array(new SharedArrayBuffer(4));
					Atomics.wait(sleeper, 0, 0, 5);
					continue;
				}
				throw error;
			}
		}
	};

	const markClosed = (info) => {
		if (closed) return;
		try {
			pumpLog();
		} catch {
			/* flush final lines best effort */
		}
		closed = true;
		closeInfo = info;
		for (const { reject, timer } of pendingResponses.values()) {
			clearTimeout(timer);
			reject(new Error("Pi RPC child exited before responding"));
		}
		pendingResponses.clear();
		emitEvent({ type: "process_close", ...info });
		resolveClose(closeInfo);
	};

	let livenessTimer;
	if (proc) {
		proc.on("error", (error) => {
			spawnError = error;
			for (const { reject, timer } of pendingResponses.values()) {
				clearTimeout(timer);
				reject(error);
			}
			pendingResponses.clear();
			emitEvent({ type: "process_error", error });
			markClosed({ code: null, signal: null, error: String(error) });
		});
		proc.on("close", (code, signal) => {
			markClosed({ code, signal });
		});
	} else {
		livenessTimer = setInterval(() => {
			try {
				pumpLog();
			} catch {
				/* ignore */
			}
			const verification = verifyProcessSnapshot(processSnapshot);
			if (!verification.ok) {
				markClosed({ code: null, signal: null, recovered: true });
			}
		}, 100);
		livenessTimer.unref?.();
	}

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
			const id = `${commandPrefix}${nextCommandId++}`;
			const timer = setTimeout(() => {
				pendingResponses.delete(id);
				reject(new Error(`RPC command timed out: ${type}`));
			}, timeoutMs);
			pendingResponses.set(id, { resolve, reject, timer });
			try {
				writeRawLine({ id, type, ...payload });
			} catch (error) {
				clearTimeout(timer);
				pendingResponses.delete(id);
				reject(error);
			}
		});

	const waitForEvent = (predicate, timeoutMs) => {
		if (recovered) {
			const historical = historicalEvents.find((event) => predicate(event));
			if (historical) {
				const promise = Promise.resolve(historical);
				promise.cancel = () => {};
				return promise;
			}
		}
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
			writeRawLine({ id: `${commandPrefix}${nextCommandId++}`, type: "abort" });
		} catch {
			/* ignore */
		}
	};

	const exec = {
		proc,
		pid,
		pgid,
		executorId,
		recovered,
		closePromise,
		sendCommand,
		waitForEvent,
		abortTurn: () => sendCommand("abort", {}, RPC_CONTROL_TIMEOUT_MS),
		sendAbortFireAndForget,
		captureState(state) {
			if (state?.sessionFile) sessionFile = state.sessionFile;
			if (state?.sessionId) sessionId = state.sessionId;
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
		getUsage: () => ({ totalTokens, assistantTurns }),
		getStderr: () => {
			try {
				if (!stderrLogPath || !fs.existsSync(stderrLogPath)) return "";
				const raw = fs.readFileSync(stderrLogPath, "utf-8");
				return raw.length > 32_000 ? raw.slice(-32_000).trim() : raw.trim();
			} catch {
				return "";
			}
		},
		getLogSnapshot() {
			let raw = Buffer.alloc(0);
			try {
				if (stdoutLogPath && fs.existsSync(stdoutLogPath)) raw = fs.readFileSync(stdoutLogPath);
			} catch {
				/* ignore */
			}
			const bytes = Math.min(consumedLineBytes, raw.length);
			const prefix = raw.subarray(0, bytes);
			return {
				logPath: stdoutLogPath,
				bytes,
				sha256: sha256(prefix),
				lineCount: linesProcessed,
				lastType: lastRecordType,
			};
		},
		refreshProcessIdentity() {
			if (recovered) return processSnapshot;
			const refreshed = captureProcessSnapshot(pid, processSnapshot?.cmdline ?? ["pi"]);
			if (refreshed) {
				processSnapshot = refreshed;
				pgid = refreshed.pgid ?? pgid;
			}
			return processSnapshot;
		},
		getRecoverySnapshot() {
			const session = sessionFile ? sessionEvidence(sessionFile) : undefined;
			const events = exec.getLogSnapshot();
			return {
				executorId,
				launch: { ...launch, sessionId: session?.id ?? sessionId ?? launch?.sessionId },
				process: { ...processSnapshot },
				session,
				events,
			};
		},
		getLaunch: () => ({ ...launch }),
		isClosed: () => closed,
		getCloseInfo: () => closeInfo,
		dispose() {
			clearInterval(tailTimer);
			if (livenessTimer) clearInterval(livenessTimer);
			try {
				if (inputFd !== undefined) fs.closeSync(inputFd);
			} catch {
				/* ignore */
			}
		},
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
	// The Executor stdin is a persisted FIFO so a restarted Supervisor can
	// reattach. Pi RPC mode handles SIGTERM by disposing its session and exiting.
	killProcessGroup(pid, "SIGTERM", proc);
	let deadline = Date.now() + Math.min(graceMs, 2_000);
	while (Date.now() < deadline && isProcessGroupAlive(pid, proc)) await delay(30);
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
		proc?.stdin?.end();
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

function requestRuntimeControl(runtime, kind, sourceSession) {
	const priority = { pause: 1, timeout: 2, cancel: 3 };
	const current = runtime.controlRequested;
	if (current && priority[current] >= priority[kind]) return;
	runtime.controlRequested = kind;
	if (kind === "pause") runtime.pendingControlSource = sourceSession;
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
	const configured = Number(input?.effectiveConfig?.timeoutMs);
	if (Number.isFinite(configured) && configured > 0) return configured;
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

function referenceTokens(value) {
	const tokens = [];
	const add = (candidate) => {
		if (typeof candidate === "string" && candidate.trim()) tokens.push(candidate.trim());
	};
	if (typeof value === "string") {
		add(value);
	} else if (value && typeof value === "object") {
		for (const key of ["ref", "id", "sha", "path", "relativePath", "digest"]) add(value[key]);
		if (typeof value.sha === "string" && value.sha.trim() && !tokens.includes(`commit:${value.sha.trim()}`)) {
			tokens.push(`commit:${value.sha.trim()}`);
		}
	}
	return uniqueRefs(tokens);
}

function normalizeReferenceValues(...sources) {
	const values = [];
	for (const source of sources) {
		if (source === undefined || source === null) continue;
		if (Array.isArray(source)) {
			for (const item of source) if (item !== undefined && item !== null) values.push(item);
		} else {
			values.push(source);
		}
	}
	return values;
}

function normalizeTaskDependencies(params) {
	const specs = [];
	const references = [];
	const addReference = (value) => {
		if (value === undefined || value === null) return;
		if (Array.isArray(value)) {
			for (const item of value) addReference(item);
			return;
		}
		references.push(cloneJson(value));
	};
	const collectEntryReferences = (entry) => {
		for (const key of [
			"references",
			"reference",
			"refs",
			"requiredReferences",
			"artifactRefs",
			"commitRefs",
			"artifact",
			"artifacts",
			"commit",
			"commits",
		]) {
			if (entry[key] !== undefined) addReference(entry[key]);
		}
	};

	const rawDeps = params.dependsOn ?? params.depends_on;
	if (rawDeps !== undefined && rawDeps !== null) {
		const list = Array.isArray(rawDeps) ? rawDeps : [rawDeps];
		for (const entry of list) {
			if (typeof entry === "string" && entry.trim()) {
				specs.push({ taskId: entry.trim() });
				continue;
			}
			if (!entry || typeof entry !== "object") continue;
			collectEntryReferences(entry);
			const taskId = entry.taskId ?? entry.task_id ?? entry.id ?? entry.task ?? entry.runId ?? entry.run_id ?? entry.ref;
			if (typeof taskId === "string" && taskId.trim()) specs.push({ taskId: taskId.trim() });
		}
	}
	for (const key of ["references", "reference", "refs", "requiredReferences", "artifactRefs", "commitRefs"]) {
		if (params[key] !== undefined) addReference(params[key]);
	}
	const seen = new Set();
	const uniqueSpecs = [];
	for (const spec of specs) {
		if (seen.has(spec.taskId)) continue;
		seen.add(spec.taskId);
		uniqueSpecs.push(spec);
	}
	return { specs: uniqueSpecs, references };
}

function isSuccessfulDependencyCard(card) {
	if (!card) return false;
	if (!SUCCESS_STATUSES.has(card.status)) return false;
	return card.validation?.passed === true;
}

function dependencyCardView(card) {
	const artifacts = cloneJson(card.artifacts ?? card.result?.artifacts ?? []) ?? [];
	const commits = cloneJson(card.commits ?? card.result?.commits ?? []) ?? [];
	const sessionFile = card.workspace?.sessionFile;
	const references = uniqueRefs([
		...(card.result?.references ?? []).filter((ref) => ref !== sessionFile && !String(ref).endsWith(".jsonl")),
		...artifacts.map((item) => item.ref),
		...commits.map((item) => item.ref),
	]);
	return {
		taskId: card.taskId,
		runId: card.runId,
		status: card.status,
		role: card.role,
		...(card.model ? { model: cloneJson(card.model) } : {}),
		...(card.provider ? { provider: card.provider } : {}),
		...(card.bundle ? { bundle: card.bundle } : {}),
		...(card.capabilities ? { capabilities: [...card.capabilities] } : {}),
		workspace: {
			strategy: card.workspace?.strategy,
			cwd: card.workspace?.cwd,
		},
		result: {
			references,
			artifacts: cloneJson(artifacts),
			commits: cloneJson(commits),
		},
		artifacts,
		commits,
		validation: {
			validator: card.validation?.validator ?? "minimal-read-only-v1",
			passed: Boolean(card.validation?.passed),
			evidence: [...(card.validation?.evidence ?? [])],
		},
		limitations: [...(card.limitations ?? [])],
		nextActions: [...(card.nextActions ?? [])],
		...(card.reason ? { reason: card.reason } : {}),
		...(card.createdAt ? { createdAt: card.createdAt } : {}),
		...(card.updatedAt ? { updatedAt: card.updatedAt } : {}),
	};
}

function findDependencyRuntime(scope, identifier) {
	if (typeof identifier !== "string" || !identifier.trim()) return undefined;
	const wanted = identifier.trim();
	if (isValidTaskId(wanted)) {
		const direct = loadRuntime(scope, wanted);
		if (direct && (direct.taskId === wanted || direct.record.card?.taskId === wanted)) return direct;
	}
	for (const runtime of loadScopeRuntimes(scope)) {
		if (runtime.taskId === wanted) return runtime;
		if (runtime.record.card?.taskId === wanted || runtime.record.card?.runId === wanted) return runtime;
	}
	return undefined;
}

function resolveTaskDependencies(scope, specs) {
	const resolved = [];
	const missing = [];
	const pending = [];
	const failed = [];
	for (const spec of specs) {
		const runtime = findDependencyRuntime(scope, spec.taskId);
		if (!runtime) {
			missing.push(spec.taskId);
			continue;
		}
		resolved.push(runtime);
		const card = runtime.record.card ?? {};
		if (TERMINAL_STATUSES.has(card.status)) {
			if (!isSuccessfulDependencyCard(card)) failed.push({ runtime, spec, card });
		} else {
			pending.push(runtime);
		}
	}
	return { resolved, missing, pending, failed };
}

function dependencyHandleInfo(card) {
	const artifacts = card.artifacts ?? card.result?.artifacts ?? [];
	const commits = card.commits ?? card.result?.commits ?? [];
	const artifactRefs = new Set();
	const commitRefs = new Set();
	const tokens = new Map();
	const addTokens = (values, ref, kind) => {
		for (const token of uniqueRefs(values)) {
			if (!tokens.has(token)) tokens.set(token, { ref, kind });
			if (kind === "artifact") artifactRefs.add(ref);
			else commitRefs.add(ref);
		}
	};
	for (const artifact of artifacts) {
		const ref = artifact.ref ?? artifact.id;
		if (!ref) continue;
		addTokens(
			[
				artifact.ref,
				artifact.id,
				artifact.path,
				artifact.relativePath,
				artifact.digest,
			],
			ref,
			"artifact",
		);
	}
	for (const commit of commits) {
		const ref = commit.ref ?? (commit.sha ? `commit:${commit.sha}` : undefined);
		if (!ref) continue;
		addTokens(
			[
				commit.ref,
				commit.sha,
				commit.id,
				commit.sha ? `commit:${commit.sha}` : undefined,
			],
			ref,
			"commit",
		);
	}
	return { artifactRefs, commitRefs, tokens, hasHandles: artifacts.length + commits.length > 0 };
}

function validateExplicitReferences(upstreamRuntimes, explicitReferences) {
	const entries = upstreamRuntimes.map((runtime) => {
		const card = runtime.record.card ?? {};
		return { runtime, card, info: dependencyHandleInfo(card) };
	});
	const inputValues = normalizeReferenceValues(explicitReferences);
	const inputTokens = [];
	const tokenSources = [];
	for (const value of inputValues) {
		const tokens = referenceTokens(value);
		if (tokens.length === 0) {
			tokenSources.push({ value, tokens: [] });
			continue;
		}
		for (const token of tokens) inputTokens.push(token);
		tokenSources.push({ value, tokens });
	}
	const unmatched = [];
	const matchedByUpstream = new Map();
	for (const source of tokenSources) {
		if (source.tokens.length === 0) {
			unmatched.push(JSON.stringify(source.value));
			continue;
		}
		let anyMatched = false;
		for (const token of source.tokens) {
			let tokenMatched = false;
			for (const entry of entries) {
				if (entry.info.tokens.has(token)) {
					tokenMatched = true;
					let set = matchedByUpstream.get(entry.runtime.taskId);
					if (!set) {
						set = new Set();
						matchedByUpstream.set(entry.runtime.taskId, set);
					}
					set.add(entry.info.tokens.get(token).ref);
				}
			}
			if (!tokenMatched) {
				const taskRef = entries.some(
					(entry) => entry.runtime.taskId === token || entry.card.runId === token,
				);
				if (taskRef) tokenMatched = true;
			}
			if (tokenMatched) anyMatched = true;
		}
		if (!anyMatched) unmatched.push(source.tokens[0]);
	}
	if (unmatched.length > 0) {
		return {
			ok: false,
			reason: `Explicit reference is not an artifact/commit handle from an upstream dependency Result Card: ${uniqueRefs(unmatched).join(", ")}`,
			evidence: [`Unrecognized explicit references: ${uniqueRefs(unmatched).join(", ")}`],
			references: uniqueRefs(inputTokens),
		};
	}
	for (const entry of entries) {
		if (!entry.info.hasHandles) continue;
		const matched = matchedByUpstream.get(entry.runtime.taskId);
		if (!matched || matched.size === 0) {
			const available = uniqueRefs([
				...entry.info.artifactRefs,
				...entry.info.commitRefs,
			]);
			return {
				ok: false,
				reason: `Downstream Task Run must explicitly reference an artifact or commit from upstream ${entry.runtime.taskId}; available: ${available.join(", ")}`,
				evidence: [
					`Upstream ${entry.runtime.taskId} produced artifact/commit references but the downstream Task Run did not explicitly reference one`,
				],
				references: uniqueRefs(inputTokens),
			};
		}
	}
	return { ok: true, references: uniqueRefs(inputTokens) };
}

function buildTaskPrompt(task, dependencyCards, explicitReferences) {
	if (!dependencyCards || dependencyCards.length === 0) return task;
	const payload = {
		dependencies: dependencyCards,
		explicitReferences: explicitReferences ?? [],
	};
	return [
		task,
		"",
		"## Explicit Upstream Dependency Result Cards",
		"Only the following structured Result Cards, validation evidence and explicit artifact/commit references from upstream Task Runs are provided. Upstream stdout, logs, session transcripts, and hidden history are intentionally not included.",
		JSON.stringify(payload, null, 2),
	].join("\n");
}

function sha256File(file) {
	return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function captureWorkspaceSnapshot(cwd) {
	const files = new Map();
	if (!cwd || !fs.existsSync(cwd)) return files;
	const stack = [cwd];
	while (stack.length > 0) {
		const dir = stack.pop();
		let entries = [];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				stack.push(full);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const stat = fs.statSync(full);
				const relativePath = path.relative(cwd, full).split(path.sep).join("/");
				files.set(relativePath, {
					path: full,
					relativePath,
					size: stat.size,
					digest: sha256File(full),
				});
			} catch {
				/* skip unreadable entries */
			}
		}
	}
	return files;
}

function isolatedGitEnv() {
	const env = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_PREFIX",
	]) {
		delete env[key];
	}
	return env;
}

function captureGitHead(cwd) {
	if (!cwd || !fs.existsSync(cwd)) return undefined;
	try {
		const result = spawnSync("git", ["-C", cwd, "rev-parse", "HEAD"], {
			encoding: "utf-8",
			timeout: 3000,
			env: isolatedGitEnv(),
		});
		if (result.status !== 0) return undefined;
		const head = String(result.stdout ?? "").trim();
		return /^[a-f0-9]{40}$/i.test(head) ? head : undefined;
	} catch {
		return undefined;
	}
}

function detectArtifactReferences(cwd, beforeFiles, taskId, runId) {
	const afterFiles = captureWorkspaceSnapshot(cwd);
	const artifacts = [];
	for (const [relativePath, after] of afterFiles.entries()) {
		const before = beforeFiles?.get(relativePath);
		if (before && before.digest === after.digest && before.size === after.size) continue;
		const ref = `artifact:${taskId}:${relativePath}`;
		artifacts.push({
			ref,
			id: ref,
			type: "artifact",
			path: after.path,
			relativePath,
			digest: `sha256:${after.digest}`,
			size: after.size,
			taskId,
			runId,
		});
	}
	artifacts.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
	return artifacts;
}

function gitOutput(cwd, args) {
	try {
		const result = spawnSync("git", ["-C", cwd, ...args], {
			encoding: "utf-8",
			timeout: 3000,
			env: isolatedGitEnv(),
		});
		if (result.status !== 0) return undefined;
		return String(result.stdout ?? "").trim();
	} catch {
		return undefined;
	}
}

function detectCommitReferences(cwd, beforeHead, taskId, runId) {
	const afterHead = captureGitHead(cwd);
	if (!afterHead || afterHead === beforeHead) return [];
	let shas = [];
	if (beforeHead) {
		const range = gitOutput(cwd, ["rev-list", `${beforeHead}..${afterHead}`]);
		shas = range ? range.split("\n").map((line) => line.trim()).filter(Boolean) : [afterHead];
	} else {
		shas = [afterHead];
	}
	const branch = gitOutput(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	return shas.map((sha) => {
		const message = gitOutput(cwd, ["show", "-s", "--format=%s", sha]) ?? "";
		const ref = `commit:${sha}`;
		return {
			ref,
			id: sha,
			type: "commit",
			sha,
			...(branch && branch !== "HEAD" ? { branch } : {}),
			...(message ? { message } : {}),
			taskId,
			runId,
		};
	});
}

function parseStructuredResultReferences(finalText) {
	if (typeof finalText !== "string" || !finalText.trim()) return [];
	const candidates = [];
	const trimmed = finalText.trim();
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) candidates.push(trimmed);
	const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi;
	let match;
	while ((match = fencePattern.exec(finalText)) !== null) {
		if (match[1]?.trim()) candidates.push(match[1].trim());
	}
	const parsed = [];
	for (const candidate of candidates) {
		let value;
		try {
			value = JSON.parse(candidate);
		} catch {
			continue;
		}
		if (!value || typeof value !== "object") continue;
		parsed.push(value);
	}
	if (parsed.length === 0) {
		const start = finalText.indexOf("{");
		const end = finalText.lastIndexOf("}");
		if (start >= 0 && end > start) {
			try {
				const value = JSON.parse(finalText.slice(start, end + 1));
				if (value && typeof value === "object") parsed.push(value);
			} catch {
				/* not structured JSON */
			}
		}
	}
	return parsed;
}

function normalizeParsedArtifacts(rawList, { cwd, taskId, runId }) {
	const result = [];
	if (!Array.isArray(rawList)) return result;
	for (const raw of rawList) {
		if (typeof raw === "string" && raw.trim()) {
			const candidate = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
			const exists = fs.existsSync(candidate) && fs.statSync(candidate).isFile();
			const relativePath = path.relative(cwd, candidate).split(path.sep).join("/");
			const ref = `artifact:${taskId}:${relativePath || raw}`;
			result.push({
				ref,
				id: ref,
				type: "artifact",
				path: candidate,
				relativePath: relativePath || raw,
				...(exists
					? { digest: `sha256:${sha256File(candidate)}`, size: fs.statSync(candidate).size }
					: {}),
				taskId,
				runId,
			});
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const rawPath = raw.path ?? raw.file ?? raw.relativePath;
		const candidate = typeof rawPath === "string" && rawPath ? path.resolve(cwd, rawPath) : undefined;
		const relativePath =
			typeof raw.relativePath === "string" && raw.relativePath
				? raw.relativePath
				: candidate
					? path.relative(cwd, candidate).split(path.sep).join("/")
					: undefined;
		const ref =
			typeof raw.ref === "string" && raw.ref.trim()
				? raw.ref.trim()
				: `artifact:${taskId}:${relativePath ?? raw.id ?? `artifact-${result.length + 1}`}`;
		let digest = typeof raw.digest === "string" ? raw.digest : undefined;
		let size = typeof raw.size === "number" ? raw.size : undefined;
		if (!digest && candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
			digest = `sha256:${sha256File(candidate)}`;
			size = fs.statSync(candidate).size;
		}
		result.push({
			ref,
			id: typeof raw.id === "string" ? raw.id : ref,
			type: "artifact",
			...(candidate ? { path: candidate } : {}),
			...(relativePath ? { relativePath } : {}),
			...(digest ? { digest } : {}),
			...(size !== undefined ? { size } : {}),
			taskId,
			runId,
		});
	}
	return result;
}

function normalizeParsedCommits(rawList, { taskId, runId }) {
	const result = [];
	if (!Array.isArray(rawList)) return result;
	for (const raw of rawList) {
		if (typeof raw === "string" && raw.trim()) {
			const sha = raw.trim().replace(/^commit:/, "");
			result.push({
				ref: `commit:${sha}`,
				id: sha,
				type: "commit",
				sha,
				taskId,
				runId,
			});
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const sha = typeof raw.sha === "string" ? raw.sha.trim() : typeof raw.id === "string" ? raw.id.trim() : undefined;
		if (!sha) continue;
		const ref =
			typeof raw.ref === "string" && raw.ref.trim() ? raw.ref.trim() : `commit:${sha}`;
		result.push({
			ref,
			id: raw.id ?? sha,
			type: "commit",
			sha,
			...(typeof raw.branch === "string" ? { branch: raw.branch } : {}),
			...(typeof raw.message === "string" ? { message: raw.message } : {}),
			taskId,
			runId,
		});
	}
	return result;
}

function normalizeParsedReferences(rawList, { cwd, taskId, runId }) {
	const artifacts = [];
	const commits = [];
	if (!Array.isArray(rawList)) return { artifacts, commits };
	for (const raw of rawList) {
		if (typeof raw === "string" && raw.trim()) {
			const value = raw.trim();
			if (value.startsWith("commit:")) {
				commits.push(...normalizeParsedCommits([value], { taskId, runId }));
			} else if (/^[a-f0-9]{40}$/i.test(value)) {
				commits.push(...normalizeParsedCommits([value], { taskId, runId }));
			} else if (value.startsWith("artifact:")) {
				artifacts.push({ ref: value, id: value, type: "artifact", taskId, runId });
			} else {
				const candidate = path.isAbsolute(value) ? value : path.resolve(cwd, value);
				if (fs.existsSync(candidate)) artifacts.push(...normalizeParsedArtifacts([value], { cwd, taskId, runId }));
			}
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const kind = String(raw.type ?? raw.kind ?? "").toLowerCase();
		if (kind === "commit" || (raw.sha && kind !== "artifact")) {
			commits.push(...normalizeParsedCommits([raw], { taskId, runId }));
		} else {
			artifacts.push(...normalizeParsedArtifacts([raw], { cwd, taskId, runId }));
		}
	}
	return { artifacts, commits };
}

function detectResultReferences({ cwd, snapshot, existing, finalText, taskId, runId }) {
	const existingArtifacts = existing?.artifacts ?? existing?.result?.artifacts ?? [];
	const existingCommits = existing?.commits ?? existing?.result?.commits ?? [];
	const detectedArtifacts = snapshot
		? detectArtifactReferences(cwd, snapshot.files, taskId, runId)
		: [];
	const detectedCommits = snapshot
		? detectCommitReferences(cwd, snapshot.gitHead, taskId, runId)
		: [];
	const parsedArtifacts = [];
	const parsedCommits = [];
	for (const object of parseStructuredResultReferences(finalText)) {
		const nested = object.result && typeof object.result === "object" ? object.result : object;
		parsedArtifacts.push(...normalizeParsedArtifacts(object.artifacts ?? nested.artifacts, { cwd, taskId, runId }));
		parsedCommits.push(...normalizeParsedCommits(object.commits ?? nested.commits, { taskId, runId }));
		const parsedRefs = normalizeParsedReferences(object.references ?? nested.references, { cwd, taskId, runId });
		parsedArtifacts.push(...parsedRefs.artifacts);
		parsedCommits.push(...parsedRefs.commits);
	}
	return {
		artifacts: mergeByRef(existingArtifacts, [...detectedArtifacts, ...parsedArtifacts]),
		commits: mergeByRef(existingCommits, [...detectedCommits, ...parsedCommits]),
	};
}

function parseOfficeInvariant(invariant) {
	let spec;
	if (typeof invariant === "string") {
		const text = invariant.trim();
		const colon = text.indexOf(":");
		const head = (colon >= 0 ? text.slice(0, colon) : text).trim();
		const value = colon >= 0 ? text.slice(colon + 1).trim() : undefined;
		const key = normalizeOfficeKey(head);
		if (["contains", "not-contains", "excludes", "starts-with", "ends-with", "equals", "matches", "regex", "min-bytes", "max-bytes", "sha256", "digest"].includes(key)) {
			spec = { type: key, value };
		} else {
			spec = { type: key };
		}
	} else if (invariant && typeof invariant === "object" && !Array.isArray(invariant)) {
		spec = { ...invariant };
	} else {
		spec = { type: String(invariant ?? "") };
	}
	const rawType = pickNonEmptyString(spec.type, spec.kind, spec.name, spec.invariant) ?? "";
	const rawValue =
		spec.value ?? spec.expected ?? spec.substring ?? spec.text ?? spec.min ?? spec.max ?? spec.pattern;
	const critical =
		spec.critical !== false &&
		spec.required !== false &&
		!["noncritical", "non-critical", "warning", "optional"].includes(
			String(spec.severity ?? "").toLowerCase(),
		);
	return {
		name: pickNonEmptyString(spec.name, rawType) ?? "invariant",
		type: normalizeOfficeKey(rawType),
		value: rawValue !== undefined && rawValue !== null ? String(rawValue) : undefined,
		critical,
		spec,
	};
}

function normalizeOfficeFormat(format, stagedPath) {
	const explicit = normalizeOfficeKey(format);
	if (explicit) {
		if (["json", "jsonld"].includes(explicit)) return "json";
		if (["csv", "tsv"].includes(explicit)) return "csv";
		if (["markdown", "md"].includes(explicit)) return "markdown";
		if (["text", "txt", "plaintext", "plain-text"].includes(explicit)) return "text";
		if (explicit === "pdf") return "pdf";
		if (["docx", "doc", "word"].includes(explicit)) return "docx";
		if (["xlsx", "xls", "spreadsheet"].includes(explicit)) return "xlsx";
		if (["pptx", "ppt", "presentation"].includes(explicit)) return "pptx";
		if (["html", "htm"].includes(explicit)) return "html";
		if (["xml"].includes(explicit)) return "xml";
		if (["yaml", "yml"].includes(explicit)) return "yaml";
		return explicit;
	}
	const ext = path.extname(stagedPath ?? "").toLowerCase();
	if (ext === ".json") return "json";
	if (ext === ".csv" || ext === ".tsv") return "csv";
	if (ext === ".md" || ext === ".markdown") return "markdown";
	if (ext === ".txt" || ext === ".log") return "text";
	if (ext === ".pdf") return "pdf";
	if (ext === ".docx" || ext === ".doc") return "docx";
	if (ext === ".xlsx" || ext === ".xls") return "xlsx";
	if (ext === ".pptx" || ext === ".ppt") return "pptx";
	if (ext === ".html" || ext === ".htm") return "html";
	if (ext === ".xml") return "xml";
	if (ext === ".yaml" || ext === ".yml") return "yaml";
	return ext ? ext.replace(/^\./, "") : "unknown";
}

function evaluateOfficeParseability({ stagedPath, buffer, contract, provider }) {
	const format = normalizeOfficeFormat(contract.format ?? contract.parseableFormat, stagedPath);
	const text = buffer.toString("utf-8");
	const evidence = [];
	const limitations = [];
	const criticalFailures = [];
	let passed = true;
	const requiresParseable = contract.parseable === true;

	if (["json"].includes(format)) {
		try {
			JSON.parse(text);
			evidence.push(`Staged Artifact parseable as JSON: ${stagedPath}`);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			criticalFailures.push(`Artifact is not parseable JSON (${stagedPath}): ${detail}`);
			passed = false;
		}
	} else if (format === "csv") {
		if (!text.trim()) {
			criticalFailures.push(`Artifact CSV is empty: ${stagedPath}`);
			passed = false;
		} else if (text.includes("\u0000")) {
			criticalFailures.push(`Artifact CSV is not valid UTF-8 text: ${stagedPath}`);
			passed = false;
		} else if (text.split(/\r?\n/).filter((line) => line.trim()).some((line) => (line.match(/"/g)?.length ?? 0) % 2 !== 0)) {
			criticalFailures.push(`Artifact CSV has unbalanced quotes: ${stagedPath}`);
			passed = false;
		} else {
			evidence.push(`Staged Artifact parseable as CSV: ${stagedPath}`);
		}
	} else if (["markdown", "text", "html", "xml", "yaml"].includes(format)) {
		if (!text.trim()) {
			criticalFailures.push(`Staged Artifact is empty ${format}: ${stagedPath}`);
			passed = false;
		} else if (text.includes("\u0000")) {
			criticalFailures.push(`Staged Artifact is not readable UTF-8 ${format}: ${stagedPath}`);
			passed = false;
		} else {
			evidence.push(`Staged Artifact parseable/readable as ${format} UTF-8 text: ${stagedPath}`);
		}
	} else if (["pdf", "docx", "xlsx", "pptx"].includes(format)) {
		const encrypted =
			format === "pdf" &&
			(buffer.includes(Buffer.from("/Encrypt")) || /encrypt/i.test(text.slice(0, 2048)));
		if (encrypted) {
			limitations.push(`Artifact appears to be an encrypted ${format}; content cannot be independently verified`);
		}
		limitations.push(
			`Independent parseability/format fidelity for ${format} could not be verified by the local Result Validator`,
		);
		evidence.push(`Staged Artifact detected as ${format}; independent parseability could not be verified`);
		if (requiresParseable) {
			criticalFailures.push(
				`Task requires a parseable ${format} artifact, but independent parseability could not be verified`,
			);
			passed = false;
		}
	} else {
		if (requiresParseable) {
			if (text.includes("\u0000")) {
				criticalFailures.push(`Task requires a parseable artifact, but ${stagedPath} is binary/unsupported format`);
				passed = false;
			} else {
				evidence.push(`Staged Artifact readable as UTF-8 text: ${stagedPath}`);
			}
		} else if (text.includes("\u0000")) {
			limitations.push(`Independent parseability/format fidelity for ${format} could not be verified`);
			evidence.push(`Staged Artifact is binary/unsupported format ${format}`);
		} else {
			evidence.push(`Staged Artifact readable as UTF-8 text: ${stagedPath}`);
		}
	}

	const validation = provider?.validation;
	const checks = [];
	if (typeof validation === "string") checks.push(validation);
	else if (validation && typeof validation === "object") {
		if (typeof validation.method === "string") evidence.push(`Provider validation method: ${validation.method}`);
		if (Array.isArray(validation.checks)) checks.push(...validation.checks);
		else if (typeof validation.checks === "string") checks.push(validation.checks);
		if (Array.isArray(validation.limitations)) {
			for (const item of validation.limitations) {
				if (typeof item === "string" && item.trim()) limitations.push(`Provider declared limitation: ${item.trim()}`);
			}
		}
	}
	for (const rawCheck of checks) {
		if (typeof rawCheck !== "string" || !rawCheck.trim()) continue;
		const check = rawCheck.trim();
		const key = normalizeOfficeKey(check);
		if (key.startsWith("limitation-") || key.startsWith("noncritical-") || /^limitation[:=]/i.test(check)) {
			const detail = check.replace(/^(limitation|noncritical)\s*[:=-]\s*/i, "").trim();
			limitations.push(`Provider declared limitation: ${detail || check}`);
			continue;
		}
		if (["non-empty-artifact", "non-empty", "nonempty-artifact"].includes(key)) {
			if (buffer.length === 0) {
				criticalFailures.push(`Provider validation failed: artifact ${stagedPath} is empty`);
				passed = false;
			} else evidence.push(`Provider validation non-empty-artifact passed (${buffer.length} bytes)`);
			continue;
		}
		if (["json-parseable", "valid-json", "parseable", "parseable-artifact"].includes(key)) {
			if (format === "json") {
				if (criticalFailures.some((item) => /parseable JSON/i.test(item))) passed = false;
				else evidence.push(`Provider validation ${check} passed`);
			} else if (criticalFailures.some((item) => /parseable could not be verified/i.test(item))) {
				// already recorded as critical when task requires parseable;
				// provider declaring parseable makes it critical too.
				if (!criticalFailures.some((item) => /Provider validation/i.test(item))) {
					criticalFailures.push(`Provider validation ${check} failed: independent parseability could not be verified`);
					passed = false;
				}
			}
		}
	}
	return { passed, evidence, limitations, criticalFailures, format };
}

function evaluateOfficeInvariant(parsed, context) {
	const { text, buffer, stagedPath, format, parseability } = context;
	const type = parsed.type;
	const value = parsed.value;
	let passed = false;
	let evidence = "";
	if (type === "non-empty" || type === "nonempty") {
		passed = text.trim().length > 0;
		evidence = `non-empty => ${passed}`;
	} else if (type === "contains") {
		passed = value !== undefined && text.includes(value);
		evidence = `contains "${value ?? ""}" => ${passed}`;
	} else if (type === "not-contains" || type === "excludes") {
		passed = value !== undefined && !text.includes(value);
		evidence = `not-contains "${value ?? ""}" => ${passed}`;
	} else if (type === "starts-with") {
		passed = value !== undefined && text.startsWith(value);
		evidence = `starts-with "${value ?? ""}" => ${passed}`;
	} else if (type === "ends-with") {
		passed = value !== undefined && text.endsWith(value);
		evidence = `ends-with "${value ?? ""}" => ${passed}`;
	} else if (type === "equals" || type === "exact") {
		passed = value !== undefined && text === value;
		evidence = `equals "${value ?? ""}" => ${passed}`;
	} else if (type === "matches" || type === "regex") {
		try {
			passed = value !== undefined && new RegExp(value, "m").test(text);
		} catch {
			passed = false;
		}
		evidence = `matches /${value ?? ""}/ => ${passed}`;
	} else if (type === "min-bytes" || type === "min-size") {
		const min = Number(value);
		passed = Number.isFinite(min) && buffer.length >= min;
		evidence = `min-bytes ${value} (actual ${buffer.length}) => ${passed}`;
	} else if (type === "max-bytes" || type === "max-size") {
		const max = Number(value);
		passed = Number.isFinite(max) && buffer.length <= max;
		evidence = `max-bytes ${value} (actual ${buffer.length}) => ${passed}`;
	} else if (type === "sha256" || type === "digest") {
		const actual = `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;
		const expected = String(value ?? "").startsWith("sha256:") ? String(value) : `sha256:${String(value ?? "")}`;
		passed = actual === expected;
		evidence = `digest ${actual} => ${passed}`;
	} else if (type === "parseable" || type === "parseable-artifact") {
		passed = parseability.passed;
		evidence = `parseable (${format}) => ${passed}`;
	} else if (type === "json-parseable" || type === "valid-json") {
		try {
			JSON.parse(text);
			passed = true;
		} catch {
			passed = false;
		}
		evidence = `json-parseable => ${passed}`;
	} else if (type === "csv-parseable") {
		passed = format === "csv" && parseability.passed;
		evidence = `csv-parseable => ${passed}`;
	} else {
		passed = false;
		evidence = `unsupported invariant type "${type || parsed.name}" could not be verified`;
	}
	return { passed, evidence: `${parsed.name}: ${evidence}` };
}

function extractOfficeDeclaredLimitations({ provider, contract, finalText }) {
	const limitations = [];
	const add = (value) => {
		if (typeof value === "string" && value.trim()) pushUnique(limitations, value.trim());
	};
	for (const item of provider?.limitations ?? []) add(String(item));
	for (const item of contract.declaredLimitations ?? []) add(`Declared limitation: ${item}`);
	for (const item of contract.limitations ?? []) add(String(item));
	if (provider?.validation && typeof provider.validation === "object" && Array.isArray(provider.validation.limitations)) {
		for (const item of provider.validation.limitations) add(`Provider declared limitation: ${item}`);
	}
	const checks = provider?.validation?.checks;
	if (Array.isArray(checks) || typeof checks === "string") {
		for (const check of Array.isArray(checks) ? checks : [checks]) {
			if (typeof check !== "string") continue;
			if (/^(?:limitation|noncritical)\s*[:=-]/i.test(check.trim())) {
				add(`Provider declared limitation: ${check.trim().replace(/^(?:limitation|noncritical)\s*[:=-]\s*/i, "")}`);
			}
		}
	}
	for (const constraint of provider?.qualityConstraints ?? []) {
		if (typeof constraint !== "string") continue;
		const trimmed = constraint.trim();
		if (
			/^(?:limitation|noncritical)\s*[:=-]/i.test(trimmed) ||
			/(?:scann|encrypt|ocr|fidelity|unverif|limitation)/i.test(trimmed)
		) {
			add(`Provider declared limitation: ${trimmed.replace(/^(?:limitation|noncritical)\s*[:=-]\s*/i, "")}`);
		}
	}
	if (Array.isArray(checks) || typeof checks === "string") {
		for (const check of Array.isArray(checks) ? checks : [checks]) {
			if (typeof check !== "string") continue;
			const trimmed = check.trim();
			if (/(?:scann|encrypt|ocr|fidelity|unverif)/i.test(trimmed) && !/^(?:limitation|noncritical)\s*[:=-]/i.test(trimmed)) {
				add(`Provider declared limitation: ${trimmed}`);
			}
		}
	}
	for (const object of parseStructuredResultReferences(finalText)) {
		const nested = object.result && typeof object.result === "object" ? object.result : object;
		const list = object.limitations ?? nested.limitations;
		if (Array.isArray(list)) {
			for (const item of list) add(`Child-reported limitation: ${String(item)}`);
		} else if (typeof list === "string" && list.trim()) {
			add(`Child-reported limitation: ${list.trim()}`);
		}
	}
	const linePattern = /^\s*(?:LIMITATION|LIMITATIONS)\s*:\s*(.+)$/gim;
	let match;
	while ((match = linePattern.exec(finalText ?? "")) !== null) {
		add(`Child-reported limitation: ${match[1].trim()}`);
	}
	return limitations;
}

function officeLimitationMatches(limitation, pattern) {
	if (typeof pattern !== "string" || !pattern.trim()) return false;
	const lowered = limitation.toLowerCase();
	const candidate = pattern.trim().toLowerCase();
	if (lowered.includes(candidate)) return true;
	try {
		return new RegExp(pattern.trim(), "i").test(limitation);
	} catch {
		return false;
	}
}

function checkOfficeLimitationRequirements(limitations, contract) {
	const failures = [];
	if (limitations.length === 0) return failures;
	if (contract.requireNoLimitations) {
		failures.push(`Limitations violate task requirement (no limitations allowed): ${limitations.join("; ")}`);
	}
	for (const pattern of contract.forbiddenLimitations ?? []) {
		for (const limitation of limitations) {
			if (officeLimitationMatches(limitation, pattern)) {
				failures.push(`Limitation violates task requirement (forbidden ${pattern}): ${limitation}`);
			}
		}
	}
	for (const limitation of limitations) {
		if (
			Array.isArray(contract.allowedLimitations) &&
			contract.allowedLimitations.length > 0 &&
			!contract.allowedLimitations.some((pattern) => officeLimitationMatches(limitation, pattern))
		) {
			failures.push(`Limitation violates task requirement (not allowed): ${limitation}`);
		}
	}
	return [...new Set(failures)];
}

function findOfficeArtifactCandidate({ workspace, contract }) {
	const root = path.resolve(workspace.cwd);
	const resolveCandidate = (raw) => {
		if (typeof raw !== "string" || !raw.trim()) return undefined;
		const value = raw.trim();
		const resolved = path.isAbsolute(value) ? path.normalize(value) : path.resolve(root, value);
		if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) return undefined;
		return resolved;
	};
	const candidates = [];
	const add = (raw, label) => {
		if (!raw) return;
		if (typeof raw === "object") {
			add(raw.path ?? raw.file ?? raw.relativePath ?? raw.name, label);
			return;
		}
		const resolved = resolveCandidate(raw);
		if (resolved && !candidates.some((item) => item.path === resolved)) {
			candidates.push({ path: resolved, declared: label });
		}
	};
	add(contract.artifact, "declared artifact");
	for (const item of contract.expectedArtifacts ?? []) add(item, "declared artifacts");
	const target = workspace.target ?? contract.target;
	if (target && workspace.projectCwd) {
		const projectCwd = path.resolve(workspace.projectCwd);
		if (target.startsWith(`${projectCwd}${path.sep}`)) {
			add(path.relative(projectCwd, target), "target relative path");
		}
	}
	if (target) add(path.basename(target), "target basename");
	const candidatesWithFiles = candidates.map((item) => {
		let exists = false;
		let isFile = false;
		try {
			const stat = fs.statSync(item.path);
			exists = true;
			isFile = stat.isFile();
		} catch {
			/* missing */
		}
		return { ...item, exists, isFile, relativePath: path.relative(root, item.path).split(path.sep).join("/") };
	});
	const declared = candidatesWithFiles.find((item) => item.declared !== "target basename" && item.declared !== "target relative path");
	if (declared) return declared;
	const targetMatched = candidatesWithFiles.find((item) => item.exists);
	if (targetMatched) return targetMatched;
	return candidatesWithFiles[0];
}

function evaluateOfficeArtifactCompletion({
	runtime,
	existing,
	workspace,
	input,
	finalText,
	artifacts,
	evidence,
	limitations,
}) {
	const contract = normalizeOfficeResultContract(input ?? {}, input?.cwd ?? workspace?.projectCwd ?? process.cwd());
	const active =
		Boolean(contract.target) ||
		Boolean(contract.artifact) ||
		(contract.expectedArtifacts?.length ?? 0) > 0 ||
		(contract.invariants?.length ?? 0) > 0 ||
		contract.format !== undefined ||
		contract.parseable !== undefined ||
		contract.requireNoLimitations === true ||
		(contract.forbiddenLimitations?.length ?? 0) > 0 ||
		(contract.allowedLimitations?.length ?? 0) > 0 ||
		(contract.declaredLimitations?.length ?? 0) > 0;
	if (!active) {
		return {
			active: false,
			criticalFailures: [],
			resultContract: undefined,
			artifact: undefined,
		};
	}
	const provider = existing.providerView ?? input?.selection?.providerView ?? input?.selection?.provider;
	const root = path.resolve(workspace?.cwd ?? input?.runCwd ?? input?.cwd ?? process.cwd());
	const baseState = workspace?.baseState ?? input?.officeBaseState ?? {};
	const target = workspace?.target ?? contract.target ?? input?.officeTarget ?? null;
	const criticalFailures = [];
	const officeLimitations = [];
	const validationEvidence = [];
	const candidate = findOfficeArtifactCandidate({ workspace: { ...workspace, cwd: root }, contract });
	let artifact;
	let stagedPath;
	let artifactDigest;
	let artifactSize = 0;
	let parseability = { passed: true, evidence: [], limitations: [], criticalFailures: [], format: "unknown" };

	if (target || baseState?.kind === "office-artifact") {
		validationEvidence.push(
			`Target Base State recorded before Task Run: target=${target ?? "(none)"} exists=${Boolean(baseState?.exists)} digest=${baseState?.digest ?? "(none)"}`,
		);
	}
	if (Array.isArray(baseState?.inputResources) && baseState.inputResources.length > 0) {
		for (const resource of baseState.inputResources) {
			validationEvidence.push(
				`Input source Base State: ${resource.path} exists=${Boolean(resource.exists)} digest=${resource.digest ?? "(none)"}`,
			);
		}
	}

	if (!candidate || !candidate.exists) {
		const missingPath = candidate?.relativePath ?? contract.artifact ?? (target ? path.basename(target) : "(undeclared)");
		const message = `Staged Artifact missing for Result Contract: ${missingPath}`;
		criticalFailures.push(message);
		validationEvidence.push(`Result Validator: ${message}`);
	} else if (!candidate.isFile) {
		const message = `Staged Artifact is not a readable file: ${candidate.relativePath}`;
		criticalFailures.push(message);
		validationEvidence.push(`Result Validator: ${message}`);
	} else {
		stagedPath = candidate.path;
		const buffer = fs.readFileSync(stagedPath);
		artifactSize = buffer.length;
		artifactDigest = `sha256:${crypto.createHash("sha256").update(buffer).digest("hex")}`;
		validationEvidence.push(`Result Validator: Staged Artifact exists at ${stagedPath}`);
		validationEvidence.push(`Result Validator: Staged Artifact digest ${artifactDigest} (${artifactSize} bytes)`);

		const seed = baseState?.stagedSeed;
		if (seed && path.resolve(seed.path) === path.resolve(stagedPath) && seed.digest === artifactDigest) {
			const message = `Staged Artifact was not created or modified from Base State: ${candidate.relativePath}`;
			criticalFailures.push(message);
			validationEvidence.push(`Result Validator: ${message}`);
		}

		const declaredDigest = pickNonEmptyString(contract.digest, contract.sha256);
		if (declaredDigest) {
			const expected = declaredDigest.startsWith("sha256:") ? declaredDigest : `sha256:${declaredDigest}`;
			if (expected !== artifactDigest) {
				const message = `Staged Artifact digest mismatch: expected ${expected}, actual ${artifactDigest}`;
				criticalFailures.push(message);
				validationEvidence.push(`Result Validator: ${message}`);
			}
		}

		parseability = evaluateOfficeParseability({ stagedPath, buffer, contract, provider });
		validationEvidence.push(...parseability.evidence);
		for (const limitation of parseability.limitations) pushUnique(officeLimitations, limitation);
		for (const failure of parseability.criticalFailures) {
			pushUnique(criticalFailures, failure);
			validationEvidence.push(`Result Validator critical failure: ${failure}`);
		}

		const parsedInvariants = (contract.invariants ?? []).map((item) => parseOfficeInvariant(item));
		for (const invariant of parsedInvariants) {
			const result = evaluateOfficeInvariant(invariant, {
				text: buffer.toString("utf-8"),
				buffer,
				stagedPath,
				format: parseability.format,
				parseability,
			});
			validationEvidence.push(`Invariant ${result.evidence}`);
			if (!result.passed) {
				if (invariant.critical) {
					const message = `Declared invariant failed: ${invariant.name} (${result.evidence})`;
					pushUnique(criticalFailures, message);
					validationEvidence.push(`Result Validator critical failure: ${message}`);
				} else {
					pushUnique(
						officeLimitations,
						`Non-critical invariant not satisfied: ${invariant.name} (${result.evidence})`,
					);
				}
			}
		}

		for (const limitation of extractOfficeDeclaredLimitations({ provider, contract, finalText })) {
			pushUnique(officeLimitations, limitation);
		}

		const relativePath = path.relative(root, stagedPath).split(path.sep).join("/");
		const ref = `artifact:${existing.taskId}:${relativePath}`;
		artifact = {
			ref,
			id: ref,
			type: "artifact",
			path: stagedPath,
			relativePath,
			digest: artifactDigest,
			size: artifactSize,
			staged: true,
			target,
			taskId: existing.taskId,
			runId: existing.runId,
			validator: OFFICE_ARTIFACT_VALIDATOR,
		};
		const existingArtifactIndex = artifacts.findIndex(
			(item) => (item.path && path.resolve(item.path) === path.resolve(stagedPath)) || item.ref === ref,
		);
		if (existingArtifactIndex >= 0) artifacts[existingArtifactIndex] = { ...artifacts[existingArtifactIndex], ...artifact };
		else artifacts.push(artifact);
	}

	for (const limitation of officeLimitations) pushUnique(limitations, limitation);
	const requirementFailures = checkOfficeLimitationRequirements(limitations, contract);
	if (requirementFailures.length > 0) {
		for (const failure of requirementFailures) {
			pushUnique(criticalFailures, failure);
			validationEvidence.push(`Result Validator critical failure: ${failure}`);
		}
	}
	const validationPassed = criticalFailures.length === 0 && Boolean(artifact);
	const resultContract = {
		target: target ?? null,
		targetPath: target ?? null,
		format: parseability.format,
		baseState,
		inputState: {
			target: { exists: Boolean(baseState?.exists), digest: baseState?.digest ?? null, size: baseState?.size ?? 0 },
			resources: baseState?.inputResources ?? [],
		},
		artifact: artifact ?? null,
		artifacts: artifact ? [artifact] : [],
		operations: [
			{
				type: "stage",
				role: existing.role,
				provider: existing.provider,
				artifact: artifact ? { path: artifact.path, relativePath: artifact.relativePath, digest: artifact.digest, size: artifact.size } : null,
				stagedAt: baseState?.capturedAt ?? existing.createdAt,
			},
			{
				type: "validate",
				validator: OFFICE_ARTIFACT_VALIDATOR,
				passed: validationPassed,
				criticalFailures: [...criticalFailures],
			},
		],
		validation: {
			validator: OFFICE_ARTIFACT_VALIDATOR,
			passed: validationPassed,
			evidence: [...validationEvidence],
		},
		limitations: [...limitations],
		status: criticalFailures.length > 0 ? "blocked" : limitations.length > 0 ? "complete-with-limitations" : "completed",
	};
	evidence.push(...validationEvidence);
	return { active: true, criticalFailures, resultContract, artifact, validationPassed };
}

function finalizeBlocked(runtime, reason, options = {}) {
	const existing = runtime.record.card;
	const timestamp = nowIso();
	const evidence = [...(existing.validation?.evidence ?? []), ...(options.evidence ?? [reason])];
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "blocked",
		role: existing.role,
		model: existing.model,
		provider: existing.provider,
		providerView: existing.providerView,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: {
			validator: options.validator ?? "task-dependency-gate-v1",
			passed: false,
			evidence: [...new Set(evidence.filter(Boolean))],
		},
		limitations: options.limitations ?? ["Downstream Task Run was blocked before Executor start"],
		nextActions: options.nextActions ?? [
			"Resolve the upstream dependency or explicit reference, then create a new Task Run",
		],
		reason,
		sourceSession: existing.sourceSession,
		dependencies: options.dependencies ?? existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		references: existing.references ?? existing.result?.references ?? [],
		createdAt: existing.createdAt ?? timestamp,
	});
	persistRecord(runtime);
	applyRetentionPoliciesForRuntime(runtime, { sourceSession: existing.sourceSession ?? "summary-only" });
	notifyWaiters(runtime);
	return cardView(runtime);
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
				: decision === "rejected"
					? "Reviewer rejected the candidate commit"
					: decision === "ambiguous"
						? "Reviewer conclusion was ambiguous; no Reviewed Commit was formed"
						: "Reviewer output did not contain an explicit REVIEW: APPROVED conclusion; no Reviewed Commit was formed",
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
		const reason =
			decision === "rejected"
				? `Reviewer rejected candidate commit ${commitSha}`
				: decision === "ambiguous"
					? `Reviewer conclusion is ambiguous or conflicting for candidate commit ${commitSha}; fail-closed without a Reviewed Commit`
					: `Reviewer output is missing a valid explicit REVIEW: APPROVED conclusion for candidate commit ${commitSha}; fail-closed without a Reviewed Commit`;
		return {
			review,
			status: "blocked",
			reason,
			nextActions: [
				decision === "rejected"
					? "Address the review findings with a new implementer Task Run; rejected candidate is not a Reviewed Commit"
					: "Request a fresh independent review with an explicit REVIEW: APPROVED or REVIEW: REJECTED conclusion",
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
	const rawFinalText = outcome.finalText ?? "";
	let finalText = rawFinalText;
	let failureReason = outcome.failureReason;
	const evidence = [...(existing.validation?.evidence ?? [])];
	const limitations = [...(existing.limitations ?? [])];
	const dependencies = existing.dependencies ?? [];
	if (dependencies.length > 0) {
		pushUnique(
			evidence,
			`Upstream dependencies satisfied: ${dependencies.map((item) => item.taskId).join(", ")}`,
		);
	}
	const summaryMaxChars = Number(input?.effectiveConfig?.summaryMaxChars ?? input?.summaryMaxChars);
	if (
		Number.isFinite(summaryMaxChars) &&
		summaryMaxChars > 0 &&
		rawFinalText.length > summaryMaxChars
	) {
		finalText = rawFinalText.slice(0, summaryMaxChars);
		evidence.push(
			`Result summary truncated to ${summaryMaxChars} characters from ${rawFinalText.length} characters`,
		);
		pushUnique(limitations, `Result summary truncated to ${summaryMaxChars} characters`);
	}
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
		if (size <= 0) pushUnique(limitations, "Persistent Pi session file is empty");
	} else {
		pushUnique(limitations, "Persistent Pi session file was not found");
	}
	if (finalText.trim()) {
		evidence.push(`Assistant response captured (${finalText.trim().length} chars)`);
	} else {
		pushUnique(limitations, "Assistant response was empty");
	}
	const stderr = exec?.getStderr?.() ?? "";
	if (stderr && failureReason) limitations.push(`Pi RPC stderr: ${stderr}`);

	const usage = exec?.getUsage?.() ?? { totalTokens: 0, assistantTurns: 0 };
	const maxTokens = Number(input?.effectiveConfig?.maxTokens);
	const maxTurns = Number(input?.effectiveConfig?.maxTurns);
	let budgetFailure;
	if (Number.isFinite(maxTokens) && maxTokens > 0 && usage.totalTokens > maxTokens) {
		budgetFailure = `Task Run exceeded token budget: ${usage.totalTokens} tokens > ${maxTokens}`;
	}
	if (Number.isFinite(maxTurns) && maxTurns > 0 && usage.assistantTurns > maxTurns) {
		const reason = `Task Run exceeded turn budget: ${usage.assistantTurns} assistant turns > ${maxTurns}`;
		budgetFailure = budgetFailure ? `${budgetFailure}; ${reason}` : reason;
	}
	if (budgetFailure) {
		evidence.push(budgetFailure);
		pushUnique(limitations, budgetFailure);
	}

	const detectedRefs = detectResultReferences({
		cwd: input.runCwd ?? input.cwd,
		snapshot: outcome.snapshot,
		existing,
		finalText,
		taskId: existing.taskId,
		runId: existing.runId,
	});
	const artifacts = detectedRefs.artifacts;
	const commits = detectedRefs.commits;
	if (artifacts.length > 0) {
		evidence.push(`Artifact references recorded: ${artifacts.map((item) => item.ref).join(", ")}`);
	}
	if (commits.length > 0) {
		evidence.push(`Commit references recorded: ${commits.map((item) => item.ref).join(", ")}`);
	}

	const officeEvaluation = evaluateOfficeArtifactCompletion({
		runtime,
		existing,
		workspace,
		input,
		finalText,
		artifacts,
		evidence,
		limitations,
	});

	let validationPassed =
		!failureReason &&
		!budgetFailure &&
		Boolean(finalText.trim()) &&
		Boolean(sessionFile && fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0);
	if (officeEvaluation.active && officeEvaluation.criticalFailures.length > 0) {
		validationPassed = false;
	}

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

	let status = failureReason ? "failed" : budgetFailure ? "blocked" : "completed";
	let reason = failureReason ?? budgetFailure;
	if (status === "completed" && !validationPassed) {
		status = "blocked";
		reason =
				officeEvaluation.active && officeEvaluation.criticalFailures.length > 0
					? `Result Validator rejected the Task Run: ${officeEvaluation.criticalFailures.join("; ")}`
					: `Result Validator rejected the Task Run: ${limitations.join("; ") || "missing evidence"}`;
	}
	if (
		status === "completed" &&
		validationPassed &&
		officeEvaluation.active &&
		(officeEvaluation.resultContract?.limitations?.length ?? 0) > 0
	) {
		status = "complete-with-limitations";
	}
	let nextActions =
		status === "completed"
			? []
			: [
					status === "blocked"
						? "Resolve the blocked reason before retrying"
						: "Inspect the run evidence; retry creates a new Task Run",
				];
	if (officeEvaluation.active) {
		if (status === "completed") {
			nextActions = [
				"Use subagent_apply promote with active Pi UI approval to deliver the Staged Artifact to its declared target",
			];
		} else if (status === "complete-with-limitations") {
			nextActions = [
				"Review the documented limitations, then use subagent_apply promote with active Pi UI approval to deliver the Staged Artifact",
			];
		} else if (status === "blocked") {
			nextActions = ["Resolve the Result Validator critical failure and start a new Task Run"];
		}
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
		providerView: existing.providerView,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		promotion: existing.promotion,
		resultContract: officeEvaluation.resultContract ?? existing.resultContract,
		workspace,
		output: finalText,
		candidateCommit,
		reviewedCommit,
		review,
		validation: {
			validator: officeEvaluation.active ? OFFICE_ARTIFACT_VALIDATOR : "minimal-read-only-v1",
			passed: validationPassed,
			evidence,
		},
		limitations,
		nextActions,
		reason,
		sourceSession: existing.sourceSession,
		dependencies,
		artifacts,
		commits,
		createdAt: existing.createdAt,
	});
	if (reviewedCommit) reviewedCommit.verificationEvidence = [...evidence];
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
	applyRetentionPoliciesForRuntime(runtime, { sourceSession: existing.sourceSession ?? "summary-only" });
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
		providerView: existing.providerView,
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
	applyRetentionPoliciesForRuntime(runtime, { sourceSession: existing.sourceSession ?? "summary-only" });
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
		providerView: existing.providerView,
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
	applyRetentionPoliciesForRuntime(runtime, { sourceSession: existing.sourceSession ?? "summary-only" });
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
	} else if (terminal.previousStatus === "orphaned") {
		evidence.push(
			"Explicit cancel requested for orphaned Task Run; the unverified Executor identity was not terminated by PID guess",
		);
	} else if (terminal.previousStatus === "suspended") {
		evidence.push("Cancel requested while suspended; no Executor process was running");
	} else if (terminal.previousStatus === "queued") {
		evidence.push("Cancel requested while queued; no Executor process was running");
	} else {
		evidence.push("Cancel requested; sent graceful termination to the Executor process group");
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
		providerView: existing.providerView,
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
	applyRetentionPoliciesForRuntime(runtime, { sourceSession: existing.sourceSession ?? "summary-only" });
	notifyWaiters(runtime);
	return cardView(runtime);
}

function verifySessionCanBeSaved(sessionFile) {
	if (!sessionFile) return { ok: false, reason: "Pi RPC did not report a session file" };
	try {
		const stat = fs.statSync(sessionFile);
		if (!stat.isFile() || stat.size <= 0) return { ok: false, reason: "session file is missing or empty" };
		const content = fs.readFileSync(sessionFile, "utf-8");
		const firstLine = content.split("\n").find((line) => line.trim());
		if (!firstLine) return { ok: false, reason: "session file is empty" };
		const header = JSON.parse(firstLine);
		if (header?.type !== "session") return { ok: false, reason: "session file header is invalid" };
		fs.accessSync(sessionFile, fs.constants.W_OK);
		fs.accessSync(path.dirname(sessionFile), fs.constants.W_OK);
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			reason: `session file cannot be written: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function pauseExecutor(runtime, exec) {
	const preflightFile = exec.getSessionFile?.() ?? exec.resolveSessionFile?.();
	const preflight = verifySessionCanBeSaved(preflightFile);
	if (!preflight.ok) {
		return {
			ok: false,
			reason: `Pause could not confirm that the Pi session can be saved before aborting the turn: ${preflight.reason}`,
		};
	}
	// Preserve any in-flight streamed output before aborting the turn when the
	// RPC child has already started receiving a response.
	const partialDeadline = Date.now() + 200;
	while (Date.now() < partialDeadline && !exec.getPartialText().trim()) {
		await delay(10);
	}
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

function notifyControlResult(runtime) {
	notifyWaiters(runtime);
}

async function waitForPauseOutcome(runtime, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (runtime.lastControlResult?.kind === "pause") return runtime.lastControlResult;
		const status = runtime.record.card?.status;
		if (status !== "running" && status !== "queued") {
			return {
				kind: "pause",
				ok: status === "suspended",
				status,
				reason: status === "suspended" ? undefined : `Task Run became ${status} before pause settled`,
			};
		}
		await delay(20);
	}
	return { kind: "pause", ok: false, reason: "Pause could not be confirmed within the control timeout; Task Run remains running" };
}

async function handleControlOutcome(runtime, exec, input, initialControl, timeoutMs) {
	let control = runtime.controlRequested ?? initialControl;
	while (true) {
		const current = runtime.controlRequested ?? control;
		if (current === "pause") {
			const paused = await pauseExecutor(runtime, exec);
			if (paused.ok) {
				const latest = runtime.controlRequested ?? "pause";
				if (latest === "pause") {
					const result = finalizeSuspended(runtime, exec, input, paused);
					runtime.controlRequested = null;
					runtime.lastControlResult = { kind: "pause", ok: true, status: "suspended", at: nowIso() };
					notifyControlResult(runtime);
					return result;
				}
				control = latest;
				continue;
			}
			if (paused.superseded) {
				control = runtime.controlRequested ?? "cancel";
				continue;
			}
			// A failed pause must not corrupt a healthy running Task Run. Leave
			// the Executor alive, clear the control request, record a diagnostic
			// and continue observing the original run so retry/cancel still work.
			runtime.controlRequested = null;
			const sourceSession = normalizeSession(runtime.pendingControlSource ?? runtime.record.card?.sourceSession);
			runtime.pendingControlSource = undefined;
			const existing = runtime.record.card;
			const evidence = [...(existing.validation?.evidence ?? [])];
			pushUnique(evidence, `Pause failed and Task Run remains running: ${paused.reason}`);
			runtime.record.card = {
				...existing,
				status: "running",
				validation: { ...(existing.validation ?? {}), evidence },
				updatedAt: nowIso(),
			};
			persistRecord(runtime);
			auditAction(runtime, "pause-failed", sourceSession);
			runtime.lastControlResult = { kind: "pause", ok: false, reason: paused.reason, at: nowIso() };
			notifyControlResult(runtime);
			return { __continue: true };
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

function activeCountForWorkspace(workspaceKey) {
	let count = 0;
	for (const entry of activeRunsByTask.values()) {
		if (entry.workspaceKey === workspaceKey) count++;
	}
	return count;
}

function removeFromWorkspaceQueue(runtime) {
	const key = runtime.scope.key;
	const queue = queuedByWorkspace.get(key);
	if (!queue) return false;
	const index = queue.findIndex(
		(entry) => entry.runtime === runtime || entry.runtime.taskId === runtime.taskId,
	);
	if (index < 0) return false;
	queue.splice(index, 1);
	if (queue.length === 0) {
		queuedByWorkspace.delete(key);
		const orderIndex = workspaceOrder.indexOf(key);
		if (orderIndex >= 0) workspaceOrder.splice(orderIndex, 1);
	}
	runtime.queueEntry = undefined;
	return true;
}

function pickNextQueued(config) {
	const maxPerWorkspace = config.scheduling.maxRunningPerWorkspace;
	const eligible = [];
	for (const key of [...workspaceOrder]) {
		const queue = queuedByWorkspace.get(key);
		if (!queue || queue.length === 0) continue;
		if (activeCountForWorkspace(key) >= maxPerWorkspace) continue;
		eligible.push(key);
	}
	if (eligible.length === 0) return undefined;
	let key = eligible[0];
	if (lastServedWorkspace && key === lastServedWorkspace && eligible.length > 1) {
		key = eligible[1];
	}
	const queue = queuedByWorkspace.get(key);
	const entry = queue.shift();
	if (queue.length === 0) {
		queuedByWorkspace.delete(key);
		const orderIndex = workspaceOrder.indexOf(key);
		if (orderIndex >= 0) workspaceOrder.splice(orderIndex, 1);
	} else {
		const orderIndex = workspaceOrder.indexOf(key);
		if (orderIndex >= 0) {
			workspaceOrder.splice(orderIndex, 1);
			workspaceOrder.push(key);
		}
	}
	lastServedWorkspace = key;
	return entry;
}

function scheduleQueued() {
	const config = loadSubagentConfig({ agentDir });
	const maxPerSupervisor = config.scheduling.maxRunningPerSupervisor;
	while (activeRunsByTask.size < maxPerSupervisor) {
		const entry = pickNextQueued(config);
		if (!entry) break;
		const { runtime, input, prompt, workspaceKey } = entry;
		runtime.queueEntry = undefined;
		if (runtime.record.card.status === "queued") {
			runtime.record.card.status = "running";
			const evidence = [...(runtime.record.card.validation?.evidence ?? [])];
			pushUnique(evidence, "Executor slot acquired; Task Run started in background");
			runtime.record.card.validation = {
				...(runtime.record.card.validation ?? {}),
				evidence,
			};
			runtime.record.card.updatedAt = nowIso();
			persistRecord(runtime);
		}
		startRunLoop(runtime, input, prompt, workspaceKey);
	}
}

function enqueueRun(runtime, input, prompt) {
	const key = runtime.scope.key;
	removeFromWorkspaceQueue(runtime);
	if (runtime.record.card.status !== "queued" && runtime.record.card.status !== "suspended") {
		runtime.record.card.status = "queued";
		runtime.record.card.updatedAt = nowIso();
	}
	const entry = { runtime, input, prompt, workspaceKey: key };
	runtime.queueEntry = entry;
	let queue = queuedByWorkspace.get(key);
	if (!queue) {
		queue = [];
		queuedByWorkspace.set(key, queue);
	}
	if (!workspaceOrder.includes(key)) workspaceOrder.push(key);
	queue.push(entry);
	activeTaskIds.add(runtime.taskId);
	persistRecord(runtime);
	scheduleQueued();
}

function startRunLoop(runtime, input, prompt, workspaceKey = runtime.scope.key) {
	activeTaskIds.add(runtime.taskId);
	activeRunsByTask.set(runtime.taskId, { workspaceKey, runtime });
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
					providerView: existing.providerView,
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
					dependencies: existing.dependencies ?? [],
					artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
					commits: existing.commits ?? existing.result?.commits ?? [],
					createdAt: existing.createdAt,
				});
				persistRecord(runtime);
				notifyWaiters(runtime);
			}
		})
		.finally(() => {
			runtime.runPromise = undefined;
			runtime.executor = undefined;
			stopRecoveryHeartbeat(runtime);
			activeTaskIds.delete(runtime.taskId);
			activeRunsByTask.delete(runtime.taskId);
			notifyWaiters(runtime);
			scheduleQueued();
			touchIdle();
		});
	runtime.runPromise = promise;
	return promise;
}

async function waitForExecutorSessionEvidence(exec, timeoutMs = 1_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		exec.resolveSessionFile();
		const session = exec.getRecoverySnapshot?.().session;
		if (session) return session;
		await delay(30);
	}
	return exec.getRecoverySnapshot?.().session;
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

	const roleProfiles = loadRoleProfiles({ agentDir, cwd: input.cwd });
	const roleProfile =
		input.roleProfile ??
		roleProfiles[input.role] ??
		BUILTIN_ROLES[input.role];
	const provider = input?.selection?.provider ?? runtime.record.input?.selection?.provider;
	if (!roleProfile) throw new Error(`Unknown Role Profile: ${input.role}`);
	if (!input.model) throw new Error("No model selected for the Delegated Task");

	const timeoutMs = resolveRunTimeoutMs(input);
	const deadlineAt = Date.now() + Math.max(0, timeoutMs);
	let timeoutTimer;
	let exec;
	const resultCwd = input.runCwd ?? input.cwd;
	const snapshot =
		roleProfile.workspaceStrategy && roleProfile.workspaceStrategy !== "read-only"
			? {
					files: captureWorkspaceSnapshot(resultCwd),
					gitHead: captureGitHead(resultCwd),
				}
			: undefined;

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
			delegationDepth: input.delegationDepth ?? 1,
			taskId: runtime.taskId,
		});
		runtime.executor = exec;

		if (runtime.controlRequested) {
			const outcome = await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
			if (!outcome?.__continue) return outcome;
		}

		timeoutTimer = setTimeout(
			() => requestRuntimeControl(runtime, "timeout"),
			Math.max(0, deadlineAt - Date.now()),
		);
		timeoutTimer.unref?.();

		const state = await exec.sendCommand("get_state");
		exec.captureState(state);
		const reportedStateModel =
			state?.model &&
			typeof state.model.provider === "string" &&
			typeof state.model.id === "string"
				? { provider: state.model.provider, id: state.model.id }
				: undefined;
		if (reportedStateModel) {
			if (
				input.model &&
				(reportedStateModel.provider !== input.model.provider ||
					reportedStateModel.id !== input.model.id)
			) {
				throw new Error(
					`Pi Executor reported model ${formatModelRef(reportedStateModel)} instead of selected ${formatModelRef(input.model)}; refusing silent model fallback`,
				);
			}
			runtime.record.card.model = reportedStateModel;
		}
		const startEvidence = [...(runtime.record.card.validation?.evidence ?? [])];
		pushUnique(
			startEvidence,
			reportedStateModel
				? `Actual Executor model reported by Pi RPC: ${formatModelRef(reportedStateModel)}`
				: `Model selected before Executor start: ${formatModelRef(input.model)}`,
		);
		runtime.record.card.validation = {
			...(runtime.record.card.validation ?? {}),
			evidence: startEvidence,
		};
		runtime.record.card.updatedAt = nowIso();
		persistRecord(runtime);
		await exec.sendCommand("set_auto_retry", { enabled: false });

		if (runtime.controlRequested) {
			const outcome = await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
			if (!outcome?.__continue) return outcome;
		}

		const settledPromise = exec.waitForEvent((event) => event?.type === "agent_settled", undefined);
		let promptResponse;
		try {
			promptResponse = await exec.sendCommand("prompt", { message: prompt });
		} catch (error) {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			if (runtime.controlRequested) {
				const outcome = await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
				if (!outcome?.__continue) return outcome;
			}
			throw error;
		}

		// Persist Recovery Evidence with session + event evidence before observing
		// the model turn so a crashed Supervisor can later verify this Executor.
		await waitForExecutorSessionEvidence(exec, 1_000);
		exec.refreshProcessIdentity?.();
		const timeoutMeta = { timeoutMs, deadlineAt };
		writeRuntimeRecovery(runtime, exec, { phase: "awaiting-settled", timeout: timeoutMeta });
		startRecoveryHeartbeat(runtime, exec);

		const disposition = promptResponse?.disposition;
		if (disposition === "handled") {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			return finalizeNormal(runtime, exec, input, {
				finalText: "",
				failureReason: "Prompt was handled without starting an agent run",
				snapshot,
			});
		}

		let settled;
		while (true) {
			const race = await waitForSettledOrControl(runtime, settledPromise);
			if (race.kind === "control" || runtime.controlRequested) {
				const outcome = await handleControlOutcome(
					runtime,
					exec,
					input,
					race.control ?? runtime.controlRequested,
					timeoutMs,
				);
				if (outcome?.__continue) continue;
				settledPromise.catch(() => {});
				settledPromise.cancel?.();
				return outcome;
			}
			settled = race.event;
			break;
		}
		let failureReason = settled?.aborted ? "Pi RPC run was aborted" : undefined;
		const last = await exec.sendCommand("get_last_assistant_text");
		const finalText = typeof last?.text === "string" ? last.text : "";
		if (!failureReason && !finalText && exec.getLastAssistantError()) failureReason = exec.getLastAssistantError();
		return finalizeNormal(runtime, exec, input, { finalText, failureReason, snapshot });
	} catch (error) {
		if (runtime.controlRequested) {
			try {
				const outcome = await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
				if (!outcome?.__continue) return outcome;
			} catch (controlError) {
				return finalizeFailed(runtime, exec, input, controlError);
			}
		}
		return finalizeFailed(runtime, exec, input, error);
	} finally {
		if (timeoutTimer) clearTimeout(timeoutTimer);
		stopRecoveryHeartbeat(runtime);
		if (exec && !exec.isClosed()) await shutdownGracefully(exec, 2_000);
		exec?.dispose?.();
	}
}

function attachRecoveredRun(runtime, evidence) {
	const existing = runtime.record.card;
	const input = {
		...(runtime.record.input ?? {}),
		role: runtime.record.input?.role ?? existing.role,
		model: runtime.record.input?.model ?? existing.model,
		cwd: runtime.record.input?.cwd ?? existing.workspace?.cwd ?? process.cwd(),
	};
	const runDir = path.join(runtime.dir, "run");
	const roleProfiles = loadRoleProfiles({ agentDir, cwd: input.cwd });
	const exec = createRpcExecutor({
		runAgentDir: agentDir,
		cwd: input.cwd,
		model: input.model,
		roleProfile: input.roleProfile ?? roleProfiles[input.role] ?? BUILTIN_ROLES[input.role],
		provider: input?.selection?.provider,
		runDir,
		runId: existing.runId,
		existingSessionFile: existing.workspace?.sessionFile ?? evidence.session?.file,
		recoveredEvidence: evidence,
	});
	runtime.executor = exec;
	const evidenceLines = [...(existing.validation?.evidence ?? [])];
	if (!evidenceLines.some((line) => /Recovery Evidence verified/i.test(String(line)))) {
		evidenceLines.push(
			`Recovery Evidence verified after Supervisor restart: process ${evidence.process.pid}, launch summary, session, heartbeat and event log mutually verified; continuing observation of the same Task Run without rerunning.`,
		);
	}
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "running",
		role: existing.role,
		model: existing.model ?? input.model,
		provider: existing.provider,
		providerView: existing.providerView,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace: {
			...(existing.workspace ?? { cwd: input.cwd, strategy: "read-only" }),
			...(evidence.session?.file ? { sessionFile: evidence.session.file } : {}),
		},
		output: existing.result?.output ?? "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		validation: {
			validator: "recovery-evidence-v1",
			passed: false,
			evidence: evidenceLines,
		},
		limitations: [...(existing.limitations ?? [])],
		nextActions: ["Use status or await to observe this recovered Task Run"],
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	runtime.record.audit.push({
		action: "recovery-verified",
		sessionId: "supervisor-recovery",
		timestamp: nowIso(),
	});
	persistRecord(runtime);

	activeTaskIds.add(runtime.taskId);
	activeRunsByTask.set(runtime.taskId, { workspaceKey: runtime.scope.key, runtime });
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	runtime.controlRequested = null;
	const promise = recoverRunLoop(runtime, exec, input, evidence)
		.catch((error) => {
			if (!TERMINAL_STATUSES.has(runtime.record.card.status) && runtime.record.card.status !== "suspended") {
				finalizeFailed(runtime, exec, input, error);
			}
		})
		.finally(() => {
			runtime.runPromise = undefined;
			runtime.executor = undefined;
			stopRecoveryHeartbeat(runtime);
			activeTaskIds.delete(runtime.taskId);
			activeRunsByTask.delete(runtime.taskId);
			notifyWaiters(runtime);
			scheduleQueued();
			touchIdle();
		});
	runtime.runPromise = promise;
	return promise;
}

async function recoverRunLoop(runtime, exec, input, evidence) {
	const timeoutMs = resolveRunTimeoutMs(input);
	const recordedDeadline = Number(evidence.timeout?.deadlineAt);
	const deadlineAt = Number.isFinite(recordedDeadline) ? recordedDeadline : Date.now() + Math.max(0, timeoutMs);
	let timeoutTimer;
	try {
		writeRuntimeRecovery(runtime, exec, {
			phase: evidence.phase && evidence.phase !== "running" ? evidence.phase : "awaiting-settled",
		});
		startRecoveryHeartbeat(runtime, exec);
		timeoutTimer = setTimeout(
			() => requestRuntimeControl(runtime, "timeout"),
			Math.max(0, deadlineAt - Date.now()),
		);
		timeoutTimer.unref?.();

		if (runtime.controlRequested) {
			return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
		}

		const settledPromise = exec.waitForEvent((event) => event?.type === "agent_settled", undefined);
		const closePromise = exec.waitForEvent((event) => event?.type === "process_close", undefined);
		let controlWaiter;
		const controlPromise = new Promise((resolve) => {
			controlWaiter = () => resolve({ kind: "control" });
			runtime.controlWaiters.add(controlWaiter);
		});
		const race = await Promise.race([
			settledPromise.then((event) => ({ kind: "settled", event })),
			closePromise.then((event) => ({ kind: "closed", event })),
			controlPromise,
		]);
		if (controlWaiter) runtime.controlWaiters.delete(controlWaiter);
		settledPromise.catch(() => {});
		settledPromise.cancel?.();
		closePromise.catch(() => {});
		closePromise.cancel?.();

		if (race.kind === "control" || runtime.controlRequested) {
			return await handleControlOutcome(
				runtime,
				exec,
				input,
				race.control ?? runtime.controlRequested,
				timeoutMs,
			);
		}
		if (race.kind === "closed") {
			return finalizeFailed(
				runtime,
				exec,
				input,
				new Error("Recovered Pi RPC Executor exited before completing the Task Run"),
			);
		}
		const settled = race.event;
		let failureReason = settled?.aborted ? "Pi RPC run was aborted" : undefined;
		let last;
		try {
			last = await exec.sendCommand("get_last_assistant_text");
		} catch (error) {
			return finalizeFailed(runtime, exec, input, error);
		}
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
		stopRecoveryHeartbeat(runtime);
		if (exec && !exec.isClosed()) await shutdownGracefully(exec, 2_000);
		exec?.dispose?.();
	}
}

function allowedMaxDepthForRole(role, config) {
	const roleMax = Number(role?.maxDelegationDepth);
	if (Number.isInteger(roleMax) && roleMax >= 1) {
		return Math.min(HARD_MAX_DELEGATION_DEPTH, roleMax);
	}
	const configured = Number(config?.scheduling?.maxDelegationDepth);
	return Math.min(
		HARD_MAX_DELEGATION_DEPTH,
		Math.max(1, Number.isFinite(configured) ? Math.floor(configured) : 1),
	);
}

function resolveTaskDepth(params, scope) {
	const raw = params.delegationDepth ?? params.depth;
	if (raw !== undefined && raw !== null && raw !== "") {
		const parsed = Number(raw);
		if (!Number.isInteger(parsed) || parsed < 1) {
			return { error: `Invalid delegation depth: ${String(raw)}` };
		}
		return { depth: parsed };
	}
	if (typeof params.parentTaskId === "string" && params.parentTaskId.trim()) {
		const parent = loadRuntime(scope, params.parentTaskId.trim());
		if (!parent) {
			return { error: `Parent Task not found in current Task Scope: ${params.parentTaskId.trim()}` };
		}
		const parentDepth = Number(parent.record.input?.delegationDepth ?? 1);
		return { depth: (Number.isFinite(parentDepth) ? parentDepth : 1) + 1 };
	}
	if (typeof params.parentRunId === "string" && params.parentRunId.trim()) {
		const parent = loadScopeRuntimes(scope).find(
			(runtime) => runtime.record.card?.runId === params.parentRunId.trim(),
		);
		if (!parent) {
			return { error: `Parent Task Run not found in current Task Scope: ${params.parentRunId.trim()}` };
		}
		const parentDepth = Number(parent.record.input?.delegationDepth ?? 1);
		return { depth: (Number.isFinite(parentDepth) ? parentDepth : 1) + 1 };
	}
	if (params.parentDelegationDepth !== undefined && params.parentDelegationDepth !== null) {
		const parentDepth = Number(params.parentDelegationDepth);
		if (Number.isFinite(parentDepth) && parentDepth >= 0) {
			return { depth: Math.floor(parentDepth) + 1 };
		}
	}
	return { depth: 1 };
}

function modelRefComplete(ref) {
	return Boolean(ref && typeof ref.provider === "string" && ref.provider && typeof ref.id === "string" && ref.id);
}

function resolveTaskModel({ params, role, config, agentDir }) {
	const registry = loadModelRegistry(agentDir);
	const hasParentModel = params.parentModel !== undefined && params.parentModel !== null;
	const parentRef = normalizeModelRef(hasParentModel ? params.parentModel : params.model);
	const requestedRaw =
		params.requestedModel !== undefined && params.requestedModel !== null
			? params.requestedModel
			: !hasParentModel && params.selectedModel !== undefined
				? params.selectedModel
				: undefined;
	const completeRef = (ref, fallbackProvider) => {
		if (!ref) return ref;
		if (ref.id && !ref.provider) {
			let provider = fallbackProvider;
			if (!provider) {
				const matches = registry.models.filter((entry) => entry.id === ref.id);
				if (matches.length === 1) provider = matches[0].provider;
			}
			if (provider) return { provider, id: ref.id };
		}
		return ref;
	};
	const requestedRef = completeRef(normalizeModelRef(requestedRaw), parentRef?.provider);
	const roleDefaultRef = completeRef(normalizeModelRef(role.defaultModel), parentRef?.provider);
	const configDefaultRef = completeRef(
		normalizeModelRef(config.models.defaultModel),
		parentRef?.provider,
	);

	let selectedRef;
	let source;
	if (requestedRef) {
		if (!modelRefComplete(requestedRef)) {
			return {
				ok: false,
				reason: `Invalid model selection: ${typeof requestedRaw === "string" ? requestedRaw : JSON.stringify(requestedRaw)}; expected provider/id`,
				evidence: ["Model selection must name a provider and model id"],
				model: requestedRef,
				source: "task",
			};
		}
		selectedRef = requestedRef;
		source = "task-narrowed";
	} else if (roleDefaultRef) {
		if (!modelRefComplete(roleDefaultRef)) {
			return {
				ok: false,
				reason: `Role Profile ${role.name} declares an invalid default model: ${formatModelRef(roleDefaultRef)}`,
				evidence: ["Role Profile default model must name provider/id"],
				model: parentRef,
				source: "role-default",
			};
		}
		selectedRef = roleDefaultRef;
		source = "role-default";
	} else if (configDefaultRef) {
		if (!modelRefComplete(configDefaultRef)) {
			return {
				ok: false,
				reason: `Agent configuration declares an invalid default model: ${formatModelRef(configDefaultRef)}`,
				evidence: ["Configured default model must name provider/id"],
				model: parentRef,
				source: "config-default",
			};
		}
		selectedRef = configDefaultRef;
		source = "config-default";
	} else if (modelRefComplete(parentRef)) {
		selectedRef = parentRef;
		source = "inherited-parent";
	} else {
		return {
			ok: false,
			reason: "No model selected for the Delegated Task",
			evidence: ["Select an available model in the parent Pi session"],
			model: parentRef,
			source: "missing",
		};
	}

	const selectedLabel = formatModelRef(selectedRef);
	if (role.allowedModels?.length && !modelAllowedByList(selectedRef, role.allowedModels)) {
		return {
			ok: false,
			reason: `Model ${selectedLabel} is not allowed by Role Profile ${role.name}; allowed models: ${role.allowedModels.map((item) => formatModelRef(item) ?? String(item)).join(", ")}`,
			evidence: [`Role Profile ${role.name} model allowlist rejected ${selectedLabel}`],
			model: selectedRef,
			source,
		};
	}
	if (config.models.allowedModels?.length && !modelAllowedByList(selectedRef, config.models.allowedModels)) {
		return {
			ok: false,
			reason: `Model ${selectedLabel} is not allowed by agent model configuration; allowed models: ${config.models.allowedModels.map((item) => formatModelRef(item) ?? String(item)).join(", ")}`,
			evidence: [`Agent model allowlist rejected ${selectedLabel}`],
			model: selectedRef,
			source,
		};
	}

	const registryEntry = registry.find(selectedRef);
	if (registry.configured && !registryEntry) {
		return {
			ok: false,
			reason: `Model ${selectedLabel} is not available in the configured model registry; refusing silent fallback`,
			evidence: [`Requested model ${selectedLabel} is not present in models.json`],
			model: selectedRef,
			source,
		};
	}

	const selectedCost = registryEntry?.cost?.known ? registryEntry.cost.score : undefined;
	const configuredCostLimits = [];
	const roleCostLimit = Number(
		role.maxCost ?? role.modelMaxCost ?? role.modelCostLimit ?? role.budget?.maxCost ?? role.budget?.maxModelCost,
	);
	if (Number.isFinite(roleCostLimit) && roleCostLimit >= 0) {
		configuredCostLimits.push({ label: `Role Profile ${role.name} cost limit`, limit: roleCostLimit });
	}
	if (config.budget.maxCost !== undefined && config.budget.maxCost !== null) {
		configuredCostLimits.push({ label: "configured budget maxCost", limit: Number(config.budget.maxCost) });
	}
	if (
		config.models.maxCost !== undefined &&
		config.models.maxCost !== null &&
		Number(config.models.maxCost) !== Number(config.budget.maxCost)
	) {
		configuredCostLimits.push({
			label: "configured model maxCost",
			limit: Number(config.models.maxCost),
		});
	}
	if (configuredCostLimits.length === 0 && parentRef && modelRefComplete(parentRef)) {
		const parentEntry = registry.find(parentRef);
		if (parentEntry?.cost?.known && parentEntry.cost.score !== undefined) {
			configuredCostLimits.push({
				label: `parent model ${formatModelRef(parentRef)} cost limit`,
				limit: parentEntry.cost.score,
			});
		}
	}
	if (selectedCost !== undefined) {
		for (const { label, limit } of configuredCostLimits) {
			if (Number.isFinite(limit) && selectedCost > limit) {
				return {
					ok: false,
					reason: `Model ${selectedLabel} cost ${selectedCost} exceeds ${label} ${limit}`,
					evidence: [`Model budget rejected ${selectedLabel}: cost ${selectedCost} > ${limit}`],
					model: selectedRef,
					source,
				};
			}
		}
	}

	const evidence = [`Model selected before Executor start: ${selectedLabel} (${source})`];
	if (registryEntry) evidence.push(`Model available in configured registry: ${selectedLabel}`);
	return {
		ok: true,
		model: selectedRef,
		source,
		entry: registryEntry,
		evidence,
	};
}

function applyRoleToolPolicy(provider, providerView, role, depth, allowedMaxDepth) {
	const originalTools = Array.isArray(provider?.tools) ? provider.tools : [];
	const canUseSubagent = Boolean(role?.allowSubagent) && depth < allowedMaxDepth;
	const roleAllowedTools =
		Array.isArray(role?.allowedTools) && role.allowedTools.length > 0
			? role.allowedTools
			: Array.isArray(role?.tools) && role.tools.length > 0
				? role.tools
				: undefined;
	const filtered = originalTools.filter((tool) => {
		if (tool === "subagent") return canUseSubagent;
		if (tool === "subagent_apply") return Boolean(role?.allowSubagentApply);
		if (roleAllowedTools && !roleAllowedTools.includes(tool)) {
			return false;
		}
		return true;
	});
	const removed = originalTools.filter((tool) => !filtered.includes(tool));
	const effectiveProvider = { ...(provider ?? {}), tools: filtered };
	const effectiveView = {
		...(providerView ?? {}),
		tools: [...filtered],
	};
	return {
		provider: effectiveProvider,
		providerView: effectiveView,
		removed,
		...(removed.length > 0 ? { evidence: `Child tool allowlist constrained by Role Profile ${role.name}: removed ${removed.join(", ")}` } : {}),
	};
}

function dependencyFailureReasons(dependencyState) {
	const reasons = [];
	if (dependencyState.missing.length > 0) {
		reasons.push(`Unknown upstream dependency Task Run: ${dependencyState.missing.join(", ")}`);
	}
	for (const failure of dependencyState.failed) {
		const card = failure.card ?? failure.runtime.record.card ?? {};
		const taskId = card.taskId ?? failure.runtime.taskId;
		const detail = card.reason ? ` (${card.reason})` : "";
		reasons.push(`Upstream dependency ${taskId} did not succeed: status=${card.status}${detail}`);
	}
	return reasons;
}

function detachDependencyWatchers(runtime) {
	for (const entry of runtime.dependencyWatchers ?? []) {
		try {
			entry.upstream.waiters.delete(entry.waiter);
		} catch {
			/* ignore */
		}
	}
	runtime.dependencyWatchers = [];
}

function scheduleDependencyCheck(runtime) {
	if (runtime.dependencyCheckScheduled) return;
	runtime.dependencyCheckScheduled = true;
	setImmediate(() => {
		runtime.dependencyCheckScheduled = false;
		maybeStartQueuedDependency(runtime);
	});
}

function attachDependencyWatchers(runtime, pendingRuntimes) {
	detachDependencyWatchers(runtime);
	for (const upstream of pendingRuntimes) {
		const waiter = () => scheduleDependencyCheck(runtime);
		upstream.waiters.add(waiter);
		runtime.dependencyWatchers.push({ upstream, waiter });
	}
}

function dependencySpecsFromInput(input) {
	if (Array.isArray(input?.dependencySpecs)) return input.dependencySpecs;
	return normalizeTaskDependencies(input ?? {}).specs;
}

function maybeStartQueuedDependency(runtime) {
	if (runtime.record.card?.status !== "queued") {
		detachDependencyWatchers(runtime);
		return;
	}
	const input = runtime.record.input ?? {};
	const specs = dependencySpecsFromInput(input);
	const explicitReferences = input.explicitReferences ?? [];
	const state = resolveTaskDependencies(runtime.scope, specs);
	detachDependencyWatchers(runtime);

	const reasons = dependencyFailureReasons(state);
	const dependencyViews = state.resolved.map((upstream) => dependencyCardView(upstream.record.card));
	if (reasons.length > 0) {
		const reason = reasons.join("; ");
		finalizeBlocked(runtime, reason, {
			validator: "task-dependency-gate-v1",
			evidence: reasons,
			dependencies: dependencyViews,
		});
		return;
	}
	if (state.pending.length > 0) {
		attachDependencyWatchers(runtime, state.pending);
		return;
	}

	const referenceCheck = validateExplicitReferences(state.resolved, explicitReferences);
	if (!referenceCheck.ok) {
		finalizeBlocked(runtime, referenceCheck.reason, {
			validator: "task-dependency-gate-v1",
			evidence: referenceCheck.evidence ?? [referenceCheck.reason],
			dependencies: dependencyViews,
		});
		return;
	}

	const existing = runtime.record.card;
	const evidence = [...(existing.validation?.evidence ?? [])].filter(
		(entry) => !/queued waiting for upstream/i.test(String(entry)),
	);
	evidence.push(`Upstream dependencies satisfied: ${dependencyViews.map((item) => item.taskId).join(", ")}`);
	if (referenceCheck.references.length > 0) {
		evidence.push(`Explicit upstream references accepted: ${referenceCheck.references.join(", ")}`);
	}
	runtime.record.card = makeCard({
		taskId: existing.taskId,
		runId: existing.runId,
		status: "queued",
		role: existing.role,
		model: existing.model ?? input.model,
		provider: existing.provider,
		providerView: existing.providerView,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		sideEffect: existing.sideEffect,
		approval: existing.approval,
		cleanup: existing.cleanup,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
		candidateCommit: existing.result?.candidateCommit ?? existing.candidateCommit,
		reviewedCommit: existing.result?.reviewedCommit ?? existing.reviewedCommit,
		review: existing.result?.review ?? existing.review,
		validation: {
			validator: existing.validation?.validator ?? "capability-provider-preflight-v1",
			passed: false,
			evidence: [...new Set(evidence)],
		},
		limitations: [],
		nextActions: ["Use status or await to observe this Task Run"],
		sourceSession: existing.sourceSession,
		dependencies: dependencyViews,
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	const dependencyTaskIds = specs.map((spec) => spec.taskId);
	const releaseInput = {
		...input,
		dependencySpecs: specs,
		explicitReferences,
		dependencyTaskIds,
		dependencyReferences: referenceCheck.references,
	};
	const hasApprovalSideEffect =
		existing.sideEffect === "controlled-delivery" || existing.sideEffect === "external-action";
	if (hasApprovalSideEffect) {
		createApprovalRequest(runtime, {
			action: "run",
			sideEffect: existing.sideEffect,
			target: existing.provider,
			summary: `Run ${existing.role} task using Provider ${existing.provider}`,
			impact: `Starts a Pi RPC Executor that may perform a ${existing.sideEffect} side effect: ${input.task ?? ""}`,
			parameters: {
				action: "run",
				taskId: existing.taskId,
				runId: existing.runId,
				role: existing.role,
				provider: existing.provider,
				bundle: existing.bundle,
				capabilities: existing.capabilities,
				task: input.task ?? "",
				cwd: input.cwd,
				...(dependencyTaskIds.length > 0 ? { dependsOn: dependencyTaskIds } : {}),
				...(explicitReferences.length > 0 ? { references: explicitReferences } : {}),
			},
			sourceSession: existing.sourceSession,
			previousStatus: "running",
		});
		return;
	}
	const taskPrompt = buildTaskPrompt(input.task ?? "", dependencyViews, referenceCheck.references);
	const prompt = input.reviewContext ? buildReviewPrompt(taskPrompt, input.reviewContext) : taskPrompt;
	enqueueRun(runtime, releaseInput, prompt);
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

const SIDE_EFFECT_ORDER = Object.freeze({
	read: 0,
	"isolated-write": 1,
	"controlled-delivery": 2,
	"external-action": 3,
});

function normalizeSideEffectValue(value, fallback = "read") {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const normalized = value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	if (["none", "read", "read-only"].includes(normalized)) return "read";
	if (["write", "isolated-write", "isolated"].includes(normalized)) return "isolated-write";
	if (["controlled-delivery", "delivery"].includes(normalized)) return "controlled-delivery";
	if (["external-action", "external"].includes(normalized)) return "external-action";
	return normalized;
}

function sideEffectOrder(value) {
	const normalized = normalizeSideEffectValue(value, "read");
	return SIDE_EFFECT_ORDER[normalized] ?? Number.POSITIVE_INFINITY;
}

function findParentRuntimeForTask(scope, params) {
	if (typeof params.parentTaskId === "string" && params.parentTaskId.trim()) {
		return loadRuntime(scope, params.parentTaskId.trim());
	}
	if (typeof params.parentRunId === "string" && params.parentRunId.trim()) {
		return loadScopeRuntimes(scope).find(
			(runtime) => runtime.record.card?.runId === params.parentRunId.trim(),
		);
	}
	return undefined;
}

function requestedResultContractKind({ roleName, role, params }) {
	const contract = params?.resultContract;
	let explicitKind;
	if (typeof contract === "string" && contract.trim()) explicitKind = contract.trim();
	else if (contract && typeof contract === "object" && !Array.isArray(contract)) {
		explicitKind = typeof contract.type === "string"
			? contract.type
			: typeof contract.kind === "string"
				? contract.kind
				: typeof contract.resultType === "string"
					? contract.resultType
					: undefined;
	}
	if (explicitKind) {
		const normalized = explicitKind
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "");
		if (!KNOWN_RESULT_CONTRACTS.includes(normalized)) return { kind: normalized, invalid: true };
		return { kind: normalized, explicit: true };
	}
	if (roleName === "implementer") return { kind: "candidate-commit" };
	if (roleName === "reviewer") return { kind: "review" };
	if (OFFICE_ARTIFACT_ROLES.has(roleName)) return { kind: "staged-artifact" };
	if (roleName === "planner") return { kind: "plan" };
	if (roleName === "scout" || roleName === "researcher") return { kind: "findings" };
	return { kind: typeof role?.resultContract === "string" ? role.resultContract : "findings" };
}

function validateRoleProfileDefinition(role, roleProfiles) {
	const errors = [];
	if (!KNOWN_WORKSPACE_STRATEGIES.includes(role.workspaceStrategy)) {
		errors.push(`Role Profile ${role.name} declares unknown workspaceStrategy: ${role.workspaceStrategy}`);
	}
	for (const strategy of role.allowedWorkspaceStrategies ?? [role.workspaceStrategy]) {
		if (!KNOWN_WORKSPACE_STRATEGIES.includes(strategy)) {
			errors.push(`Role Profile ${role.name} declares unknown allowed workspace strategy: ${strategy}`);
		}
	}
	if (
		role.allowedWorkspaceStrategies?.length &&
		!role.allowedWorkspaceStrategies.includes(role.workspaceStrategy)
	) {
		errors.push(
			`Role Profile ${role.name} workspaceStrategy ${role.workspaceStrategy} is not in allowedWorkspaceStrategies`,
		);
	}
	for (const contract of role.allowedResultContracts ?? []) {
		if (!KNOWN_RESULT_CONTRACTS.includes(contract)) {
			errors.push(`Role Profile ${role.name} declares unknown Result Contract: ${contract}`);
		}
	}
	if (role.maxSideEffect !== undefined) {
		const ceiling = normalizeSideEffectValue(role.maxSideEffect, "invalid");
		if (!(ceiling in SIDE_EFFECT_ORDER)) {
			errors.push(`Role Profile ${role.name} declares unknown max Side Effect: ${role.maxSideEffect}`);
		}
	}
	for (const subagent of role.allowedSubagents ?? []) {
		if (!roleProfiles[subagent]) {
			errors.push(`Role Profile ${role.name} allows unknown subagent Role Profile: ${subagent}`);
		}
	}
	return errors;
}

function parentRoleConstraintsForTask({ parentRuntime, roleProfiles, childRole, contractKind }) {
	const errors = [];
	if (!parentRuntime) return errors;
	const parentCard = parentRuntime.record.card ?? {};
	const parentRole =
		parentRuntime.record.input?.roleProfile ??
		roleProfiles[parentRuntime.record.input?.role ?? parentCard.role] ??
		roleProfiles[parentCard.role];
	if (!parentRole) return errors;
	const childName = childRole.name;
	if (parentRole.allowSubagent === false) {
		errors.push(`Parent Role Profile ${parentRole.name} does not allow delegating to child Role Profile ${childName}`);
	}
	if (
		Array.isArray(parentRole.allowedSubagents) &&
		parentRole.allowedSubagents.length > 0 &&
		!parentRole.allowedSubagents.includes(childName)
	) {
		errors.push(
			`Child Role Profile ${childName} is not allowed by parent Role Profile ${parentRole.name}; allowed: ${parentRole.allowedSubagents.join(", ")}`,
		);
	}
	const parentWorkspaces =
		Array.isArray(parentRole.allowedWorkspaceStrategies) && parentRole.allowedWorkspaceStrategies.length > 0
			? parentRole.allowedWorkspaceStrategies
			: [parentRole.workspaceStrategy];
	if (parentWorkspaces.length > 0 && !parentWorkspaces.includes(childRole.workspaceStrategy)) {
		errors.push(
			`Child workspace strategy ${childRole.workspaceStrategy} exceeds parent Role Profile ${parentRole.name} policy (${parentWorkspaces.join(", ")})`,
		);
	}
	if (
		Array.isArray(parentRole.allowedResultContracts) &&
		parentRole.allowedResultContracts.length > 0 &&
		!parentRole.allowedResultContracts.includes(contractKind)
	) {
		errors.push(
			`Requested Result Contract ${contractKind} is not allowed by parent Role Profile ${parentRole.name}; allowed: ${parentRole.allowedResultContracts.join(", ")}`,
		);
	}
	return errors;
}

function providerCardFields({ provider, selection, toolPolicy }) {
	return {
		provider: provider.id,
		providerView: toolPolicy.providerView,
		providerSelection: {
			providerId: provider.id,
			bundle: selection.bundle,
			capabilities: selection.requiredCapabilities,
			autoSelected: selection.autoSelected,
			probe: selection.probe,
			...(toolPolicy.removed.length > 0 ? { restrictedTools: toolPolicy.removed } : {}),
		},
		bundle: selection.bundle,
		capabilities: selection.requiredCapabilities,
	};
}

function createTaskRun(params, action) {
	let roleName = typeof params.role === "string" && params.role ? params.role : "scout";
	let task = typeof params.task === "string" ? params.task : "";
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;
	const sourceSession = normalizeSession(params.sourceSession);
	const config = loadSubagentConfig({ agentDir, cwd });
	const rawTimeout = params.timeoutMs ?? params.timeout;
	let timeoutMs =
		rawTimeout !== undefined && rawTimeout !== null
			? parseTimeoutMs({ timeoutMs: rawTimeout })
			: config.defaults.timeoutMs;
	if (
		config.defaults.maxTimeoutMs !== undefined &&
		config.defaults.maxTimeoutMs !== null &&
		timeoutMs > config.defaults.maxTimeoutMs
	) {
		timeoutMs = config.defaults.maxTimeoutMs;
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) timeoutMs = config.defaults.timeoutMs;
	const effectiveConfig = {
		timeoutMs,
		maxTimeoutMs: config.defaults.maxTimeoutMs,
		summaryMaxChars: config.defaults.summaryMaxChars,
		maxTokens: config.budget.maxTokens,
		maxCost: config.budget.maxCost ?? config.models.maxCost,
		maxTurns: config.budget.maxTurns,
	};
	const timeoutFields = { timeoutMs };
	const pinned = parseBooleanParam(params.pin ?? params.pinned) ?? false;
	const summaryOnly = parseSummaryOnlyParam(params);
	const retention = resolveRetentionInfo(config, params);
	const retentionFields = { pinned, summaryOnly, retention };
	const parentModelRef = normalizeModelRef(params.parentModel ?? params.model);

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
	const roleProfiles = loadRoleProfiles({ agentDir, cwd });
	const roleProfile = roleProfiles[roleName];
	const normalizedDependencies = normalizeTaskDependencies(params);
	const dependencySpecs = normalizedDependencies.specs;
	const explicitReferences = normalizedDependencies.references;
	const dependencyTaskIds = dependencySpecs.map((spec) => spec.taskId);
	const dependencyFields = { dependencySpecs, explicitReferences, dependencyTaskIds };

	const scope = makeScope(cwd);
	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: roleProfile?.workspaceStrategy ?? "read-only", cwd };
	const isOfficeArtifactRole = OFFICE_ARTIFACT_ROLES.has(roleName);
	const officeResultContract = isOfficeArtifactRole
		? normalizeOfficeResultContract(params, cwd)
		: undefined;
	const officeTarget = officeResultContract?.target;

	let selectedModel = parentModelRef;
	let delegationDepth = 1;

	const makeBlockedRuntime = ({
		reason,
		evidence,
		nextActions,
		validator,
		extraCard,
		inputExtra,
		workspace = baseWorkspace,
		selectionInfo,
		dependencies,
		limitations,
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
			model: extraCard?.model ?? selectedModel,
			...cardExtras,
			...(extraCard ?? {}),
			workspace,
			validation: {
				validator: validator ?? "scheduling-policy-v1",
				passed: false,
				evidence: [...new Set([reason, ...(evidence ?? [])].filter(Boolean))],
			},
			limitations: limitations ?? ["Task Run was blocked before Executor start"],
			nextActions: nextActions ?? ["Inspect the blocked reason and start a new Task Run"],
			reason,
			sourceSession,
			...(dependencies ? { dependencies } : {}),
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
				effectiveConfig,
				roleProfile,
				delegationDepth,
				...dependencyFields,
				...(inputExtra ?? {}),
				...(selectionInfo?.selectionInput ?? {}),
			},
			...retentionFields,
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	};
	const registerBlocked = makeBlockedRuntime;

	const dependencyState = resolveTaskDependencies(scope, dependencySpecs);
	const dependencyFailures = dependencyFailureReasons(dependencyState);
	if (dependencyFailures.length > 0) {
		const reason = dependencyFailures.join("; ");
		const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
		return makeBlockedRuntime({
			reason,
			evidence: dependencyFailures,
			validator: "task-dependency-gate-v1",
			limitations: ["Downstream Task Run was blocked before Executor start"],
			nextActions: ["Resolve or redo the upstream Task Run, then create a new downstream Task Run"],
			dependencies,
		});
	}

	let blocked;
	if (!task.trim()) {
		blocked = {
			reason: "Task input is empty",
			nextActions: ["Provide a non-empty task description"],
		};
	} else if (!roleProfile) {
		blocked = {
			reason: `Unknown Role Profile: ${roleName}. Available: ${Object.keys(roleProfiles).join(", ")}`,
			nextActions: ["Choose an available Role Profile"],
		};
	} else if (!roleProfile.bundle && !(roleProfile.bundles?.length > 0)) {
		blocked = {
			reason: `Role Profile ${roleName} does not declare an allowed Capability Bundle`,
			nextActions: ["Configure a valid Capability Bundle for the Role Profile"],
		};
	} else if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
		blocked = {
			reason: `Task workspace does not exist: ${cwd}`,
			nextActions: ["Run the task from an existing workspace directory"],
		};
	}
	if (blocked) {
		return makeBlockedRuntime({
			reason: blocked.reason,
			nextActions: blocked.nextActions,
			validator: "minimal-read-only-v1",
		});
	}

	const roleDefinitionErrors = validateRoleProfileDefinition(roleProfile, roleProfiles);
	if (roleDefinitionErrors.length > 0) {
		return makeBlockedRuntime({
			reason: `Invalid Role Profile ${roleName} configuration: ${roleDefinitionErrors.join("; ")}`,
			evidence: roleDefinitionErrors,
			nextActions: ["Fix the Role Profile capability, subagent, workspace or Result Contract fields before creating a Run"],
			validator: "role-profile-validation-v1",
		});
	}
	const contractSelection = requestedResultContractKind({ roleName, role: roleProfile, params });
	if (contractSelection.invalid) {
		return makeBlockedRuntime({
			reason: `Unknown requested Result Contract type: ${contractSelection.kind}`,
			evidence: [`Known Result Contracts: ${KNOWN_RESULT_CONTRACTS.join(", ")}`],
			nextActions: ["Request a supported Result Contract type"],
			validator: "role-profile-validation-v1",
		});
	}
	if (
		Array.isArray(roleProfile.allowedResultContracts) &&
		roleProfile.allowedResultContracts.length > 0 &&
		!roleProfile.allowedResultContracts.includes(contractSelection.kind)
	) {
		return makeBlockedRuntime({
			reason: `Requested Result Contract ${contractSelection.kind} is not allowed by Role Profile ${roleName}; allowed: ${roleProfile.allowedResultContracts.join(", ")}`,
			evidence: [`Role Profile ${roleName} Result Contract allowlist rejected ${contractSelection.kind}`],
			nextActions: ["Narrow the task to an allowed Result Contract or choose another Role Profile"],
			validator: "role-profile-validation-v1",
		});
	}
	const parentRuntime = findParentRuntimeForTask(scope, params);
	const parentConstraintErrors = parentRoleConstraintsForTask({
		parentRuntime,
		roleProfiles,
		childRole: roleProfile,
		contractKind: contractSelection.kind,
	});
	if (parentConstraintErrors.length > 0) {
		return makeBlockedRuntime({
			reason: `Task exceeds parent Role Profile authority: ${parentConstraintErrors.join("; ")}`,
			evidence: parentConstraintErrors,
			nextActions: ["Narrow the child Role Profile/workspace/Result Contract to fit the parent Role Profile"],
			validator: "role-profile-validation-v1",
			inputExtra: { contractKind: contractSelection.kind },
		});
	}
	const depthResult = resolveTaskDepth(params, scope);
	if (depthResult.error) {
		return makeBlockedRuntime({ reason: depthResult.error });
	}
	delegationDepth = depthResult.depth;
	const allowedMaxDepth = allowedMaxDepthForRole(roleProfile, config);
	if (delegationDepth > allowedMaxDepth) {
		return makeBlockedRuntime({
			reason: `Delegation depth ${delegationDepth} exceeds maximum allowed depth ${allowedMaxDepth} for Role Profile ${roleName}`,
			evidence: [`Default maximum delegation depth is 1; explicit Role Profile allowance is at most ${HARD_MAX_DELEGATION_DEPTH}`],
			nextActions: ["Reduce delegation depth or explicitly allow depth 2 in the Role Profile"],
			inputExtra: { delegationDepth },
		});
	}

	const modelResolution = resolveTaskModel({ params, role: roleProfile, config, agentDir });
	if (!modelResolution.ok) {
		return makeBlockedRuntime({
			reason: modelResolution.reason,
			evidence: modelResolution.evidence,
			extraCard: {
				...(modelResolution.model ? { model: modelResolution.model } : {}),
				bundle: roleProfile.bundle,
				capabilities: roleProfile.capabilities,
			},
			inputExtra: { delegationDepth },
		});
	}
	selectedModel = modelResolution.model;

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
			dependencies: dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card)),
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

	const selectedSideEffect = normalizeSideEffectValue(selection.provider.sideEffect, "read");
	const sideEffectCeilingErrors = [];
	if (roleProfile.maxSideEffect !== undefined) {
		const roleCeiling = normalizeSideEffectValue(roleProfile.maxSideEffect, "read");
		if (sideEffectOrder(selectedSideEffect) > sideEffectOrder(roleCeiling)) {
			sideEffectCeilingErrors.push(
				`Provider ${selection.provider.id} Side Effect ${selectedSideEffect} exceeds Role Profile ${roleName} maximum ${roleCeiling}`,
			);
		}
	}
	if (parentRuntime) {
		const parentCard = parentRuntime.record.card ?? {};
		const parentRole =
			parentRuntime.record.input?.roleProfile ??
			roleProfiles[parentRuntime.record.input?.role ?? parentCard.role] ??
			roleProfiles[parentCard.role];
		if (parentRole?.maxSideEffect !== undefined) {
			const parentCeiling = normalizeSideEffectValue(parentRole.maxSideEffect, "read");
			if (sideEffectOrder(selectedSideEffect) > sideEffectOrder(parentCeiling)) {
				sideEffectCeilingErrors.push(
					`Provider ${selection.provider.id} Side Effect ${selectedSideEffect} exceeds parent Role Profile ${parentRole.name} maximum ${parentCeiling}`,
				);
			}
		}
		if (parentCard.sideEffect) {
			const parentCeiling = normalizeSideEffectValue(parentCard.sideEffect, "read");
			if (sideEffectOrder(selectedSideEffect) > sideEffectOrder(parentCeiling)) {
				sideEffectCeilingErrors.push(
					`Provider ${selection.provider.id} Side Effect ${selectedSideEffect} exceeds parent Task Side Effect ceiling ${parentCeiling}`,
				);
			}
		}
	}
	if (sideEffectCeilingErrors.length > 0) {
		return registerBlocked({
			reason: `Task requested authority exceeds Role Profile maximum: ${sideEffectCeilingErrors.join("; ")}`,
			evidence: sideEffectCeilingErrors,
			nextActions: ["Choose a Provider within the Role Profile/parent Side Effect ceiling or narrow the task"],
			validator: "role-profile-validation-v1",
			selectionInfo: {
				bundle: selection.bundle,
				capabilities: selection.requiredCapabilities,
				candidates: selection.candidates,
				requestedProvider: selection.requestedProvider ?? requestedProvider,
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
	} else if (isOfficeArtifactRole) {
		try {
			workspace = createStagedArtifactWorkspace({
				runtimeDir: taskDir(scope, taskId),
				runId,
				roleProfile,
				cwd,
				target: officeTarget,
				resultContract: officeResultContract,
				provider: selection.provider,
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return registerBlocked({
				reason: `Staged artifact directory creation failed: ${reason}`,
				nextActions: ["Verify Supervisor-owned Run Workspace storage is writable"],
				validator: OFFICE_ARTIFACT_VALIDATOR,
				evidence: [reason],
				limitations: ["Task Run was blocked before Executor start"],
			});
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

	const toolPolicy = applyRoleToolPolicy(
		selection.provider,
		selection.providerView,
		roleProfile,
		delegationDepth,
		allowedMaxDepth,
	);
	const provider = toolPolicy.provider;
	const providerView = toolPolicy.providerView;
	const sideEffect = provider.sideEffect ?? "read";
	const requiresApproval = sideEffect === "controlled-delivery" || sideEffect === "external-action";
	const selectionInput = {
		...params,
		role: roleName,
		task,
		cwd,
		runCwd: workspace.cwd,
		...timeoutFields,
		effectiveConfig,
		roleProfile,
		delegationDepth,
		model: selectedModel,
		parentModel: parentModelRef,
		...dependencyFields,
		...(isOfficeArtifactRole
			? {
					officeTarget: workspace.target ?? officeTarget ?? null,
					officeResultContract: officeResultContract ?? {},
					officeBaseState: workspace.baseState,
				}
			: {}),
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
			...(toolPolicy.removed.length > 0 ? { restrictedTools: toolPolicy.removed } : {}),
		},
	};

	if (dependencyState.pending.length > 0) {
		const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
		const card = makeCard({
			taskId,
			runId,
			status: "queued",
			role: roleName,
			model: selectedModel,
			...providerCardFields({ provider, selection, toolPolicy }),
			sideEffect,
			workspace,
			...(reviewContext
				? {
						review: {
							decision: "pending",
							targetTaskId: reviewContext.targetTaskId,
							targetRunId: reviewContext.targetRunId,
							commit: reviewContext.candidateCommit,
						},
					}
				: {}),
			validation: {
				validator: "capability-provider-preflight-v1",
				passed: false,
				evidence: [
					...modelResolution.evidence,
					`Delegation depth ${delegationDepth} within allowed maximum ${allowedMaxDepth}`,
					`Task Run queued waiting for upstream dependencies: ${dependencyState.pending.map((item) => item.taskId).join(", ")}`,
					`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
					...(toolPolicy.evidence ? [toolPolicy.evidence] : []),
					...(workspace.isolation === "git-worktree"
						? [
								`Git worktree ${workspace.worktree} on branch ${workspace.branch} from Base State ${workspace.baseState?.commit}`,
							]
						: []),
				],
			},
			limitations: ["Task Run is queued waiting for upstream dependencies"],
			nextActions: ["Use status or await to observe this Task Run"],
			sourceSession,
			dependencies,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: selectionInput,
			...retentionFields,
			card,
			audit: [],
			approvals: [],
			generation: 0,
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		scheduleDependencyCheck(runtime);
		return runtime;
	}

	const referenceCheck = validateExplicitReferences(dependencyState.resolved, explicitReferences);
	if (!referenceCheck.ok) {
		const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model: selectedModel,
			...providerCardFields({ provider, selection, toolPolicy }),
			sideEffect,
			workspace,
			validation: {
				validator: "task-dependency-gate-v1",
				passed: false,
				evidence: [...new Set([referenceCheck.reason, ...(referenceCheck.evidence ?? [])])],
			},
			limitations: ["Downstream Task Run was blocked before Executor start"],
			nextActions: ["Pass explicit artifact/commit references from the upstream Result Card, then create a new Task Run"],
			reason: referenceCheck.reason,
			sourceSession,
			dependencies,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: selectionInput,
			...retentionFields,
			card,
			audit: [],
			approvals: [],
			generation: 0,
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	}

	selectionInput.dependencyReferences = referenceCheck.references;
	const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
	const evidence = [
		...modelResolution.evidence,
		requiresApproval
			? `Task Run awaits approval for ${sideEffect} side effect before Executor start`
			: "Task Run started in background",
		`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
		`Delegation depth ${delegationDepth} within allowed maximum ${allowedMaxDepth}`,
		...(toolPolicy.evidence ? [toolPolicy.evidence] : []),
		...(workspace.isolation === "git-worktree"
			? [`Git worktree ${workspace.worktree} on branch ${workspace.branch} from Base State ${workspace.baseState?.commit}`]
			: []),
		...(dependencies.length > 0
			? [`Upstream dependencies satisfied: ${dependencies.map((item) => item.taskId).join(", ")}`]
			: []),
		...(referenceCheck.references.length > 0
			? [`Explicit upstream references accepted: ${referenceCheck.references.join(", ")}`]
			: []),
	];
	const card = makeCard({
		taskId,
		runId,
		status: requiresApproval ? "awaiting-approval" : "queued",
		role: roleName,
		model: selectedModel,
		...providerCardFields({ provider, selection, toolPolicy }),
		sideEffect,
		workspace,
		...(reviewContext ? { review: { decision: "pending", targetTaskId: reviewContext.targetTaskId, targetRunId: reviewContext.targetRunId, commit: reviewContext.candidateCommit } } : {}),
		validation: {
			validator: "capability-provider-preflight-v1",
			passed: false,
			evidence,
		},
		nextActions: [
			requiresApproval
				? "Confirm or reject the pending approval in an active Pi UI"
				: "Use status or await to observe this Task Run",
		],
		sourceSession,
		dependencies,
	});
	const record = {
		version: 1,
		scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
		input: selectionInput,
		...retentionFields,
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
				...(dependencyTaskIds.length > 0 ? { dependsOn: dependencyTaskIds } : {}),
				...(explicitReferences.length > 0 ? { references: explicitReferences } : {}),
			},
			sourceSession,
			previousStatus: "running",
		});
		return runtime;
	}
	const taskPrompt = buildTaskPrompt(task, dependencies, referenceCheck.references);
	const prompt = reviewContext ? buildReviewPrompt(taskPrompt, reviewContext) : taskPrompt;
	enqueueRun(runtime, selectionInput, prompt);
	return runtime;
}

function persistPromotionBlock(runtime, { reason, evidence = [], drift, target, artifact, baseState, resultStatus, currentTargetState, sourceSession }) {
	const existing = runtime.record.card ?? {};
	const validationEvidence = [...(existing.validation?.evidence ?? [])];
	for (const line of evidence) pushUnique(validationEvidence, line);
	pushUnique(validationEvidence, `Promotion blocked: ${reason}`);
	const prior = existing.promotion ?? {};
	const promotion = {
		status: "blocked",
		action: "promote",
		target: target ?? drift?.target ?? prior.target ?? null,
		...(artifact ? { stagedArtifact: cloneJson(artifact) } : prior.stagedArtifact ? { stagedArtifact: cloneJson(prior.stagedArtifact) } : {}),
		...(baseState ? { baseState: cloneJson(baseState) } : prior.baseState ? { baseState: cloneJson(prior.baseState) } : {}),
		...(currentTargetState ? { currentTargetState: cloneJson(currentTargetState) } : {}),
		...(drift?.diff ? { diff: drift.diff } : {}),
		reason,
		resultStatus: resultStatus ?? prior.resultStatus ?? (existing.status === "blocked" ? prior.resultStatus : existing.status) ?? "completed",
		resultValidationPassed: true,
		originalValidation: cloneJson(prior.originalValidation ?? existing.validation ?? {}),
		blockedAt: nowIso(),
	};
	runtime.record.card = {
		...existing,
		status: "blocked",
		sideEffect: "controlled-delivery",
		approval: existing.approval,
		promotion,
		validation: {
			...(existing.validation ?? {}),
			passed: false,
			evidence: validationEvidence,
		},
		reason,
		updatedAt: nowIso(),
	};
	persistRecord(runtime);
	auditAction(runtime, "promotion:blocked", normalizeSession(sourceSession ?? runtime.record.lastPromotionSourceSession ?? "supervisor"));
	notifyWaiters(runtime);
	return cardView(runtime);
}

function verifyStagedArtifactForPromotion(runtime) {
	const card = runtime.record.card ?? {};
	const input = runtime.record.input ?? {};
	const contract = card.resultContract ?? (input.officeResultContract ? normalizeOfficeResultContract(input, input.cwd) : undefined);
	const workspace = card.workspace ?? {};
	const artifact = contract?.artifact ?? workspace.resultContract?.artifact ?? null;
	const target = workspace.target ?? contract?.target ?? input.officeTarget ?? null;
	const baseState = workspace.baseState ?? input.officeBaseState ?? null;
	if (!OFFICE_ARTIFACT_ROLES.has(card.role) && workspace.isolation !== OFFICE_STAGED_ISOLATION) {
		return {
			ok: false,
			reason: `Promotion only applies to office author/analyst Staged Artifacts; Task Run role is ${card.role}`,
			nextActions: ["Use subagent_apply integrate for reviewed code delivery"],
		};
	}
	const lastPromotionApproval = [...(runtime.record.approvals ?? [])]
		.reverse()
		.find((approval) => approval.action === "promote");
	const resultStatus =
		card.promotion?.resultStatus ??
		(card.status === "awaiting-approval"
			? lastPromotionApproval?.previousStatus ?? runtime.record.previousStatus ?? "completed"
			: card.status);
	if (!SUCCESS_STATUSES.has(resultStatus)) {
		return {
			ok: false,
			reason: `Cannot promote ${card.status} Task Run; only validated completed or complete-with-limitations Staged Artifacts can be promoted`,
			nextActions: ["Resolve the Task Run result or create a new Task Run"],
		};
	}
	const resultValidationPassed =
		(card.status !== "blocked" && card.validation?.passed === true) ||
		(Boolean(card.promotion?.resultValidationPassed) && card.status === "blocked" && Boolean(card.promotion?.diff));
	if (!resultValidationPassed) {
		return {
			ok: false,
			reason: "Result Validator did not pass for this Task Run; promotion is blocked",
			nextActions: ["Inspect the Result Validator evidence and create a new Task Run"],
		};
	}
	if (!artifact || typeof artifact.path !== "string") {
		return {
			ok: false,
			reason: "No validated Staged Artifact is recorded in the Result Contract; promotion is blocked",
			nextActions: ["Run an office author/analyst Task Run with a declared target and Result Contract"],
		};
	}
	if (!target) {
		return {
			ok: false,
			reason: "No declared target is recorded for Promotion; promotion is blocked",
			nextActions: ["Declare target on the office Task Run so Base State can be recorded"],
		};
	}
	if (!baseState || baseState.kind !== "office-artifact") {
		return {
			ok: false,
			reason: "No target Base State is recorded for Promotion; promotion is blocked",
			nextActions: ["Create a new Task Run that records the target Base State before work begins"],
		};
	}
	if (!fs.existsSync(artifact.path) || !fs.statSync(artifact.path).isFile()) {
		return {
			ok: false,
			reason: `Staged Artifact is missing or no longer readable: ${artifact.path}`,
			nextActions: ["Inspect the Run Workspace; create a new Task Run if the Staged Artifact was removed"],
		};
	}
	const actualDigest = `sha256:${sha256File(artifact.path)}`;
	const actualSize = fs.statSync(artifact.path).size;
	if (actualDigest !== artifact.digest) {
		return {
			ok: false,
			reason: `Staged Artifact digest changed after Result Validator passed: expected ${artifact.digest}, actual ${actualDigest}`,
			nextActions: ["Do not trust changed staging output; create a new Task Run and validate again"],
		};
	}
	return {
		ok: true,
		artifact: { ...artifact, path: artifact.path, digest: actualDigest, size: actualSize },
		target,
		baseState,
		resultStatus,
		contract,
	};
}

function requestPromotionApproval(runtime, {
	artifact,
	target,
	baseState,
	currentTargetState,
	drift,
	diff,
	resultStatus,
	baseStateMatches,
	sourceSession,
}) {
	const previousStatus = resultStatus ?? runtime.record.card.promotion?.resultStatus ?? runtime.record.card.status;
	const summaryParts = [
		`Promote Staged Artifact ${artifact.relativePath} (${artifact.digest}, ${artifact.size} bytes) to ${target}`,
		`Base State ${baseState?.exists ? baseState.digest : "absent"}`,
	];
	if (drift) {
		summaryParts.push(
			`Target drift detected: current target is ${currentTargetState.exists ? currentTargetState.digest : "absent"}; overwrite re-confirmation required after drift block`,
		);
	}
	const parameters = {
		action: "promote",
		taskId: runtime.taskId,
		runId: runtime.record.card.runId,
		target,
		stagedPath: artifact.path,
		stagedDigest: artifact.digest,
		stagedSize: artifact.size,
		baseStateDigest: baseState?.digest ?? null,
		baseStateExists: Boolean(baseState?.exists),
		expectedTargetState: {
			exists: Boolean(currentTargetState.exists),
			digest: currentTargetState.digest ?? null,
			size: currentTargetState.size ?? 0,
		},
		baseStateMatches: Boolean(baseStateMatches),
		overwriteDrift: Boolean(drift),
		...(diff ? { driftDiff: diff } : {}),
	};
	createApprovalRequest(runtime, {
		action: "promote",
		sideEffect: "controlled-delivery",
		target,
		summary: summaryParts.join("; "),
		impact: `Writes/replaces target ${target} with the validated Staged Artifact ${artifact.digest}; target Base State is ${baseState?.exists ? baseState.digest : "absent"}${drift ? "; drift override is explicitly re-confirmed in this approval" : ""}. Staged Artifact and Run Workspace are retained.${diff ? `\nCurrent target diff:\n${diff}` : ""}`,
		parameters,
		sourceSession,
		previousStatus,
	});
	return cardView(runtime);
}

function handlePromote(runtime, params, sourceSession) {
	let card = runtime.record.card;
	const input = runtime.record.input ?? {};
	if (card.status === "awaiting-approval") {
		const awaitingOther = [...(runtime.record.approvals ?? [])]
			.reverse()
			.find((approval) => approval.action !== "promote" && approval.status === "pending");
		if (awaitingOther) {
			return cardView(runtime, {
				reason: `Cannot promote while ${awaitingOther.action} approval is pending; resolve it first`,
			});
		}
	}

	const preflight = verifyStagedArtifactForPromotion(runtime);
	if (!preflight.ok) {
		const blocked = persistPromotionBlock(runtime, {
			reason: preflight.reason,
			evidence: preflight.evidence,
			target: runtime.record.card.workspace?.target,
			baseState: runtime.record.card.workspace?.baseState,
			resultStatus: runtime.record.card.status === "blocked" ? runtime.record.card.promotion?.resultStatus : runtime.record.card.status,
			sourceSession,
		});
		return cardView(runtime, {
			status: preflight.reason.includes("Result Validator") ? "blocked" : blocked.status,
			reason: preflight.reason,
			nextActions: preflight.nextActions ?? blocked.nextActions,
		});
	}
	const { artifact, target, baseState, resultStatus } = preflight;
	if (typeof params.target === "string" && params.target.trim()) {
		const requested = resolveOfficeTarget(params.target, input.cwd ?? runtime.record.card.workspace?.projectCwd ?? process.cwd());
		if (requested && requested !== target) {
			return persistPromotionBlock(runtime, {
				reason: `Promotion target ${requested} does not match the declared target ${target}`,
				evidence: [`Declared target is part of the Result Contract; refusing to write a different target`],
				target,
				artifact,
				baseState,
				resultStatus,
				sourceSession,
			});
		}
	}

	const currentTargetState = captureTargetBaseState(target);
	const baseStateMatches = valueMatchesState(currentTargetState, baseState);
	if (!baseStateMatches) {
		const prior = runtime.record.card.promotion;
		const priorDrift = prior?.status === "blocked" && prior?.diff !== undefined ? prior : undefined;
		const priorResultStatus = prior?.resultStatus ?? resultStatus;
		const alreadyReconfirmed = Boolean(
			priorDrift &&
				priorDrift.currentTargetState &&
				valueMatchesState(currentTargetState, priorDrift.currentTargetState),
		);
		if (!alreadyReconfirmed) {
			const diff = officeDiffText(target, artifact.path);
			const reason = `Target drift detected for ${target}: Base State ${baseState?.exists ? baseState.digest : "absent"} no longer matches current target ${currentTargetState.exists ? currentTargetState.digest : "absent"}; promotion blocked until overwrite is re-confirmed`;
			const evidence = [
				`Promotion Base State check failed: base=${baseState?.exists ? baseState.digest : "absent"}, current=${currentTargetState.exists ? currentTargetState.digest : "absent"}`,
				...(diff ? [`Current target diff:\n${diff}`] : []),
			];
			const blocked = persistPromotionBlock(runtime, {
				reason,
				evidence,
				drift: { target, baseState, currentTargetState, diff },
				target,
				artifact,
				baseState,
				resultStatus: priorResultStatus,
				currentTargetState,
				sourceSession,
			});
			return blocked;
		}
		const diff = priorDrift.diff ?? officeDiffText(target, artifact.path);
		const result = requestPromotionApproval(runtime, {
			artifact,
			target,
			baseState,
			currentTargetState,
			drift: true,
			diff,
			resultStatus: priorResultStatus,
			baseStateMatches: false,
			sourceSession,
		});
		return result;
	}
	return requestPromotionApproval(runtime, {
		artifact,
		target,
		baseState,
		currentTargetState,
		drift: false,
		diff: undefined,
		resultStatus,
		baseStateMatches: true,
		sourceSession,
	});
}

function executePromotion(runtime, approval, sourceSession, credential) {
	const existing = runtime.record.card ?? {};
	const credentialCheck = verifyConsumedApprovalCredential(runtime, approval, credential, {
		action: "promote",
		target: approval.parameters?.target,
	});
	if (!credentialCheck.ok) {
		return cardView(runtime, { status: "blocked", reason: credentialCheck.reason });
	}
	const parameters = approval.parameters ?? {};
	const priorStatus = approval.previousStatus ?? existing.promotion?.resultStatus ?? "completed";
	const priorOriginalValidation = existing.promotion?.originalValidation ?? existing.validation ?? {};
	const artifact = existing.resultContract?.artifact ?? existing.promotion?.stagedArtifact;
	const target = parameters.target;
	const expectedState = parameters.expectedTargetState;
	const fail = (reason, evidence = [], currentTargetState) => {
		const promotion = {
			...((existing.promotion && typeof existing.promotion === "object") ? existing.promotion : {}),
			status: "blocked",
			action: "promote",
			target,
			stagedArtifact: artifact ? cloneJson(artifact) : null,
			baseState: cloneJson(existing.workspace?.baseState ?? {}),
			...(currentTargetState ? { currentTargetState: cloneJson(currentTargetState) } : {}),
			reason,
			resultStatus: priorStatus,
			resultValidationPassed: true,
			originalValidation: cloneJson(priorOriginalValidation),
			blockedAt: nowIso(),
		};
		const evidenceList = [...(priorOriginalValidation.evidence ?? []), ...evidence, `Promotion blocked: ${reason}`];
		runtime.record.card = {
			...existing,
			status: "blocked",
			approval: publicApprovalView(approval),
			promotion,
			validation: { ...priorOriginalValidation, passed: false, evidence: [...new Set(evidenceList)] },
			reason,
			updatedAt: nowIso(),
		};
		persistRecord(runtime);
		auditAction(runtime, "promotion:blocked", sourceSession);
		notifyWaiters(runtime);
		return cardView(runtime);
	};
	if (!artifact || !artifact.path || !fs.existsSync(artifact.path) || !fs.statSync(artifact.path).isFile()) {
		return fail(`Staged Artifact is missing before Promotion: ${artifact?.path ?? "(none)"}`);
	}
	const actualStagedDigest = `sha256:${sha256File(artifact.path)}`;
	if (actualStagedDigest !== parameters.stagedDigest || actualStagedDigest !== artifact.digest) {
		return fail(
			`Staged Artifact digest changed before Promotion: approved ${parameters.stagedDigest}, actual ${actualStagedDigest}`,
		);
	}
	const currentTargetState = captureTargetBaseState(target);
	if (!valueMatchesState(currentTargetState, expectedState)) {
		const diff = officeDiffText(target, artifact.path);
		return fail(
			`Target drift detected before Promotion write: expected ${expectedState?.exists ? expectedState.digest : "absent"}, current ${currentTargetState.exists ? currentTargetState.digest : "absent"}; expectedTargetState no longer matches`,
			[
				`Promotion approval was bound to target state ${expectedState?.exists ? expectedState.digest : "absent"}; current target is ${currentTargetState.exists ? currentTargetState.digest : "absent"}`,
				...(diff ? [`Current target diff:\n${diff}`] : []),
			],
			currentTargetState,
		);
	}
	let tempPath;
	try {
		fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		tempPath = path.join(
			path.dirname(target),
			`.${path.basename(target)}.subagent-promote-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.tmp`,
		);
		fs.copyFileSync(artifact.path, tempPath);
		try {
			const mode = fs.statSync(artifact.path).mode & 0o777;
			fs.chmodSync(tempPath, mode || 0o644);
		} catch {
			/* mode preservation is best effort */
		}
		const tempState = captureTargetBaseState(tempPath);
		if (tempState.digest !== actualStagedDigest) {
			throw new Error(`copied Staged Artifact digest mismatch: expected ${actualStagedDigest}, got ${tempState.digest}`);
		}
		fs.renameSync(tempPath, target);
		tempPath = undefined;
	} catch (error) {
		if (tempPath && fs.existsSync(tempPath)) {
			try {
				fs.rmSync(tempPath, { force: true });
			} catch {
				/* ignore */
			}
		}
		const reason = error instanceof Error ? error.message : String(error);
		return fail(`Promotion write failed: ${reason}`, [`Promotion write failed: ${reason}`], currentTargetState);
	}
	const promotedTargetState = captureTargetBaseState(target);
	const driftOverridden = Boolean(parameters.overwriteDrift);
	const evidence = [
		...(priorOriginalValidation.evidence ?? []),
		`Approved controlled-delivery promote wrote Staged Artifact ${artifact.path} (${actualStagedDigest}) to ${target}`,
		`Single-use approval credential consumed inside Supervisor for request ${approval.requestId}`,
		`Promotion Base State check: ${parameters.baseStateMatches ? "target matched recorded Base State" : "target drift was re-confirmed by explicit approval"}`,
		`Promotion target state after write: ${promotedTargetState.digest} (${promotedTargetState.size} bytes)`,
	];
	const promotion = {
		status: "completed",
		action: "promote",
		target,
		stagedArtifact: cloneJson({ ...artifact, digest: actualStagedDigest }),
		baseState: cloneJson(existing.workspace?.baseState ?? {}),
		previousTargetState: cloneJson(expectedState ?? {}),
		promotedTargetState,
		driftOverridden,
		...(parameters.driftDiff ? { diff: parameters.driftDiff } : {}),
		approvalRequestId: approval.requestId,
		decidedBy: normalizeSession(sourceSession),
		executedAt: nowIso(),
		resultStatus: priorStatus,
		resultValidationPassed: true,
		originalValidation: {
			...priorOriginalValidation,
			passed: true,
			evidence: [...new Set(evidence)],
		},
	};
	const updated = {
		...existing,
		status: priorStatus,
		sideEffect: approval.sideEffect,
		approval: publicApprovalView(approval),
		promotion,
		validation: {
			...(priorOriginalValidation ?? existing.validation ?? {}),
			passed: true,
			evidence: [...new Set(evidence)],
		},
		updatedAt: nowIso(),
		nextActions: [],
	};
	delete updated.reason;
	runtime.record.card = updated;
	runtime.record.lastPromotionSourceSession = normalizeSession(sourceSession);
	persistRecord(runtime);
	auditAction(runtime, "promotion:executed", sourceSession);
	notifyWaiters(runtime);
	return cardView(runtime);
}

function performCleanupArtifacts(runtime, sourceSession, options = {}) {
	const taskRoot = path.resolve(runtime.dir);
	const scopesRootResolved = path.resolve(scopesRoot);
	if (!taskRoot.startsWith(`${scopesRootResolved}${path.sep}`)) {
		throw new Error("Refusing to cleanup a path outside Supervisor-owned Task Run storage");
	}
	const existing = runtime.record.card ?? {};
	const workspaceInfo = existing.workspace ?? {};
	const workspaceResolved = path.resolve(taskRoot, "workspace");
	const worktreePath =
		typeof workspaceInfo.worktree === "string" && workspaceInfo.worktree
			? path.resolve(workspaceInfo.worktree)
			: workspaceInfo.isolation === "git-worktree"
				? workspaceResolved
				: undefined;
	if (
		worktreePath &&
		(worktreePath === workspaceResolved || worktreePath.startsWith(`${taskRoot}${path.sep}`)) &&
		fs.existsSync(worktreePath)
	) {
		if (workspaceInfo.isolation === "git-worktree" && typeof workspaceInfo.repositoryRoot === "string") {
			try {
				runGit(workspaceInfo.repositoryRoot, ["worktree", "remove", "--force", worktreePath], {
					allowFailure: true,
				});
			} catch {
				/* fall back to direct Supervisor-owned path removal and prune below */
			}
		}
	}
	let entriesBefore = [];
	try {
		entriesBefore = fs.readdirSync(taskRoot);
	} catch {
		entriesBefore = [];
	}
	const removed = [];
	const kept = [path.join(taskRoot, "task.json")];
	for (const entry of entriesBefore) {
		if (entry === "task.json") continue;
		const full = path.join(taskRoot, entry);
		if (fs.existsSync(full) || fs.existsSync(path.dirname(full))) {
			removed.push(full);
		}
		fs.rmSync(full, { recursive: true, force: true });
	}
	let branchRemoved;
	if (workspaceInfo.isolation === "git-worktree" && typeof workspaceInfo.repositoryRoot === "string") {
		try {
			runGit(workspaceInfo.repositoryRoot, ["worktree", "prune"], { allowFailure: true });
		} catch {
			/* best effort metadata cleanup */
		}
		const taskBranch = typeof workspaceInfo.branch === "string" ? workspaceInfo.branch.trim() : "";
		const targetBranches = new Set(
			[
				existing.integration?.targetBranch,
				existing.integration?.branch,
				workspaceInfo.baseState?.branch,
			].filter((value) => typeof value === "string" && value.trim()),
		);
		if (taskBranch && taskBranch.startsWith("subagent/") && !targetBranches.has(taskBranch)) {
			try {
				const removedBranch = runGit(workspaceInfo.repositoryRoot, ["branch", "-D", taskBranch], {
					allowFailure: true,
				});
				if (removedBranch.ok) branchRemoved = taskBranch;
			} catch {
				/* branch cleanup is best effort; target branches are never touched */
			}
		}
	}
	if (existing.promotion?.status === "completed" && typeof existing.promotion?.target === "string") {
		pushUnique(kept, existing.promotion.target);
	}
	if (existing.integration?.status === "completed") {
		if (typeof existing.integration?.repositoryRoot === "string") {
			pushUnique(kept, existing.integration.repositoryRoot);
		}
		if (typeof existing.integration?.targetLocation === "string") {
			pushUnique(kept, existing.integration.targetLocation);
		}
	}
	const cleanup = {
		status: "completed",
		action: "cleanup",
		trigger: options.trigger ?? "explicit",
		mode: options.mode ?? "full",
		target: taskRoot,
		removed,
		kept,
		...(branchRemoved ? { branchesRemoved: [branchRemoved] } : {}),
		decidedBy: normalizeSession(sourceSession),
		executedAt: nowIso(),
		sideEffect: "controlled-delivery",
		...(options.approvalRequestId ? { approvalRequestId: options.approvalRequestId } : {}),
		...(options.retentionMs !== undefined
			? {
					retentionMs: options.retentionMs,
					retentionDays: options.retentionMs / (24 * 60 * 60 * 1000),
					policy: `${options.retentionMs / (24 * 60 * 60 * 1000)}-day`,
				}
			: {}),
	};
	runtime.record.cleanup = cleanup;
	return cleanup;
}

function applySummaryOnlyPrivacy(runtime) {
	const card = runtime.record.card ?? {};
	const workspace = card.workspace ?? {};
	const result = card.result ?? {};
	const redactedWorkspace = {
		strategy: workspace.strategy ?? "read-only",
		cwd: workspace.cwd,
		...(workspace.isolation ? { isolation: workspace.isolation } : {}),
		detailsRetained: false,
	};
	if (workspace.target && card.promotion?.status === "completed") {
		redactedWorkspace.target = workspace.target;
	}
	runtime.record.input = {
		role: card.role,
		cwd: workspace.cwd,
		summaryOnly: true,
		taskRedacted: true,
		detailsRedacted: true,
	};
	runtime.record.card = {
		...card,
		summaryOnly: true,
		workspace: redactedWorkspace,
		result: {
			output: result.output ?? "",
			references: [],
			artifacts: [],
			commits: [],
		},
		artifacts: [],
		commits: [],
		references: [],
		dependencies: [],
		validation: {
			validator: card.validation?.validator ?? "minimal-read-only-v1",
			passed: Boolean(card.validation?.passed),
			evidence: ["Detailed logs, session and Run Workspace removed by summary-only retention mode"],
		},
		limitations: [...(card.limitations ?? [])],
		nextActions: [...(card.nextActions ?? [])],
		cleanup: runtime.record.cleanup,
	};
	delete runtime.record.card.resultContract;
	delete runtime.record.card.promotion;
	delete runtime.record.card.integration;
	delete runtime.record.card.approval;
	delete runtime.record.card.sideEffect;
	delete runtime.record.card.review;
	delete runtime.record.card.candidateCommit;
	delete runtime.record.card.reviewedCommit;
}

function maybeApplySummaryOnly(runtime, sourceSession = "summary-only") {
	if (!runtime.record.summaryOnly) return false;
	const status = runtime.record.card?.status;
	if (!TERMINAL_STATUSES.has(status)) return false;
	if (runtime.record.summaryPruned) return false;
	runtime.record.summaryPruned = true;
	const cleanup = performCleanupArtifacts(runtime, sourceSession, {
		trigger: "summary-only",
		mode: "summary-only",
	});
	applySummaryOnlyPrivacy(runtime);
	runtime.record.card.cleanup = cleanup;
	runtime.record.card.updatedAt = nowIso();
	runtime.record.audit.push({
		action: "summary-only:applied",
		sessionId: normalizeSession(sourceSession),
		timestamp: nowIso(),
	});
	persistRecord(runtime);
	return true;
}

function runtimeRetentionMs(runtime, config) {
	const dayMs = 24 * 60 * 60 * 1000;
	const own = runtime.record.retention ?? {};
	const ownMs = Number(own.retentionMs);
	const configured = Number(config?.retention?.retentionMs ?? config?.retention?.defaultRetentionMs);
	let ms;
	if (own.explicit === true || own.source === "task") {
		ms = Number.isFinite(ownMs) && ownMs >= 0 ? ownMs : 14 * dayMs;
	} else if (Number.isFinite(configured) && configured >= 0) {
		ms = configured;
	} else if (Number.isFinite(ownMs) && ownMs >= 0 && own.source !== "config") {
		ms = ownMs;
	} else {
		ms = 14 * dayMs;
	}
	const maxRetentionDays = Number(config?.retention?.maxRetentionDays ?? config?.retention?.maxDays);
	if (Number.isFinite(maxRetentionDays) && maxRetentionDays >= 1 && ms > maxRetentionDays * dayMs) {
		ms = maxRetentionDays * dayMs;
	}
	return ms;
}

function runtimeAgeBase(runtime, extraTimestamps = []) {
	const card = runtime.record.card ?? {};
	const raw = [card.createdAt, card.updatedAt, ...extraTimestamps];
	const times = [];
	for (const value of raw) {
		if (typeof value === "number" && Number.isFinite(value)) times.push(value);
		else if (typeof value === "string" && value.trim()) {
			const parsed = Date.parse(value);
			if (Number.isFinite(parsed)) times.push(parsed);
		}
	}
	try {
		const stat = fs.statSync(path.join(runtime.dir, "task.json"));
		if (Number.isFinite(stat.mtimeMs)) times.push(stat.mtimeMs);
	} catch {
		/* task file may already be gone */
	}
	if (times.length === 0) return undefined;
	return Math.min(...times);
}

function pruneForAutomaticRetention(runtime, { sourceSession, retentionMs, now = Date.now() }) {
	const cleanup = performCleanupArtifacts(runtime, sourceSession, {
		trigger: "automatic-retention",
		mode: "full",
		retentionMs,
	});
	const existing = runtime.record.card ?? {};
	runtime.record.card = {
		...existing,
		cleanup,
		updatedAt: new Date(now).toISOString(),
	};
	runtime.record.audit.push({
		action: "retention-cleanup",
		sessionId: normalizeSession(sourceSession),
		timestamp: nowIso(),
	});
	persistRecord(runtime);
	return true;
}

function applyRetentionPoliciesForRuntime(
	runtime,
	{ sourceSession = "automatic-retention", config, now = Date.now(), extraTimestamps = [] } = {},
) {
	const card = runtime.record.card ?? {};
	const status = card.status;
	if (!TERMINAL_STATUSES.has(status)) return false;
	if (runtime.record.summaryOnly) {
		return maybeApplySummaryOnly(runtime, sourceSession);
	}
	if (runtime.record.pinned) return false;
	if (runtime.record.cleanup?.status === "completed") return false;
	const effectiveConfig = config ?? loadSubagentConfig({ agentDir });
	const retentionMs = runtimeRetentionMs(runtime, effectiveConfig);
	const oldest = runtimeAgeBase(runtime, extraTimestamps);
	if (oldest === undefined) return false;
	if (now - oldest < retentionMs) return false;
	return pruneForAutomaticRetention(runtime, { sourceSession, retentionMs, now });
}

function sweepExpiredTasks({ sourceSession = "automatic-retention", now = Date.now() } = {}) {
	const config = loadSubagentConfig({ agentDir });
	let cleaned = 0;
	let scanned = 0;
	if (!fs.existsSync(scopesRoot)) return { scanned, cleaned };
	let scopeEntries = [];
	try {
		scopeEntries = fs.readdirSync(scopesRoot, { withFileTypes: true });
	} catch {
		return { scanned, cleaned };
	}
	for (const scopeEntry of scopeEntries) {
		if (!scopeEntry.isDirectory()) continue;
		const tasksDir = path.join(scopesRoot, scopeEntry.name, "tasks");
		if (!fs.existsSync(tasksDir)) continue;
		let taskEntries = [];
		try {
			taskEntries = fs.readdirSync(tasksDir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const taskEntry of taskEntries) {
			if (!taskEntry.isDirectory()) continue;
			const taskId = taskEntry.name;
			if (!isValidTaskId(taskId)) continue;
			const dir = path.join(tasksDir, taskId);
			const file = path.join(dir, "task.json");
			if (!fs.existsSync(file)) continue;
			let parsed;
			try {
				parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
			} catch {
				continue;
			}
			const diskCard = parsed?.card ?? {};
			const activeRuntime = tasksById.get(taskId);
			if (LIVE_STATUSES.has(diskCard.status)) continue;
			if (activeRuntime && LIVE_STATUSES.has(activeRuntime.record.card?.status)) continue;
			scanned++;
			let runtime =
				activeRuntime && activeRuntime.scope.key === scopeEntry.name
					? activeRuntime
					: activeRuntime ??
						loadRuntime(
							{
								agentDir,
								workspaceIdentity: parsed?.scope?.workspaceIdentity ?? dir,
								key: scopeEntry.name,
							},
							taskId,
						);
			if (!runtime) continue;
			if (parsed?.pinned !== undefined || parsed?.card?.pinned !== undefined) {
				runtime.record.pinned = Boolean(parsed.pinned ?? parsed.card?.pinned);
			}
			if (parsed?.summaryOnly !== undefined || parsed?.card?.summaryOnly !== undefined) {
				runtime.record.summaryOnly = Boolean(parsed.summaryOnly ?? parsed.card?.summaryOnly);
			}
			if (parsed?.retention !== undefined || parsed?.card?.retention !== undefined) {
				runtime.record.retention = cloneJson(parsed.retention ?? parsed.card?.retention);
			}
			if (runtime.record.card && typeof runtime.record.card === "object") {
				if (typeof diskCard.createdAt === "string" && diskCard.createdAt) {
					runtime.record.card.createdAt = diskCard.createdAt;
				}
				if (typeof diskCard.updatedAt === "string" && diskCard.updatedAt) {
					runtime.record.card.updatedAt = diskCard.updatedAt;
				}
			}
			const timestamps = [diskCard.createdAt, diskCard.updatedAt].filter(
				(value) => typeof value === "string" && value.trim(),
			);
			try {
				timestamps.push(fs.statSync(file).mtimeMs);
			} catch {
				/* ignore */
			}
			const applied = applyRetentionPoliciesForRuntime(runtime, {
				sourceSession,
				config,
				now,
				extraTimestamps: timestamps,
			});
			if (applied) cleaned++;
			if (
				runtime &&
				!activeTaskIds.has(runtime.taskId) &&
				!runtime.runPromise &&
				!runtime.executor &&
				runtime.waiters.size === 0 &&
				!(runtime.dependencyWatchers?.length > 0) &&
				TERMINAL_STATUSES.has(runtime.record.card?.status)
			) {
				tasksById.delete(runtime.taskId);
			}
		}
	}
	return { scanned, cleaned };
}

function pruneTasksCache(limit = 200) {
	if (tasksById.size <= limit) return;
	const candidates = [];
	for (const [taskId, runtime] of tasksById) {
		if (
			activeTaskIds.has(taskId) ||
			runtime.runPromise ||
			runtime.executor ||
			runtime.waiters.size > 0 ||
			(runtime.dependencyWatchers?.length ?? 0) > 0 ||
			!TERMINAL_STATUSES.has(runtime.record.card?.status)
		) {
			continue;
		}
		candidates.push({
			taskId,
			updatedAt: String(runtime.record.card?.updatedAt ?? runtime.record.card?.createdAt ?? ""),
		});
	}
	candidates.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
	for (const entry of candidates.slice(0, Math.max(0, tasksById.size - limit))) {
		tasksById.delete(entry.taskId);
	}
}

function resolveReviewedCommitRuntime(runtime, scope) {
	const card = runtime.record.card ?? {};
	const direct = card.result?.reviewedCommit ?? card.reviewedCommit;
	if (direct) return { runtime, card, reviewed: direct };
	// Allow callers to target the completed implementer Task Run as a
	// convenience only when exactly one approved independent review binds its
	// exact candidate commit. The reviewed binding still lives on the reviewer
	// Task Run and must pass the same exact checks.
	if (card.role === "implementer") {
		const candidate = card.result?.candidateCommit ?? card.candidateCommit;
		if (!candidate?.sha) return { runtime, card, reviewed: undefined };
		const reviewers = loadScopeRuntimes(scope)
			.filter((item) => {
				const itemCard = item.record.card ?? {};
				const reviewed = itemCard.result?.reviewedCommit ?? itemCard.reviewedCommit;
				return (
					reviewed &&
					(reviewed.conclusion ?? reviewed.reviewConclusion) === "approved" &&
					reviewed.sha === candidate.sha &&
					reviewed.implementer?.taskId === card.taskId &&
					reviewed.implementer?.runId === card.runId
				);
			})
			.sort((a, b) => {
				const at = String(
					(a.record.card?.result?.reviewedCommit ?? a.record.card?.reviewedCommit)?.reviewedAt ?? "",
				);
				const bt = String(
					(b.record.card?.result?.reviewedCommit ?? b.record.card?.reviewedCommit)?.reviewedAt ?? "",
				);
				return at < bt ? 1 : at > bt ? -1 : 0;
			});
		if (reviewers.length > 1) {
			return {
				runtime,
				card,
				reviewed: undefined,
				ambiguity: {
					count: reviewers.length,
					taskIds: reviewers.map((item) => item.taskId),
					runIds: reviewers.map((item) => item.record.card?.runId),
					reason: `Multiple approved independent reviews bind candidate commit ${candidate.sha}: ${reviewers
						.map((item) => `${item.taskId}/${item.record.card?.runId}`)
						.join(", ")}`,
				},
			};
		}
		if (reviewers.length === 1) {
			const latest = reviewers[0];
			const latestCard = latest.record.card ?? {};
			return {
				runtime: latest,
				card: latestCard,
				reviewed: latestCard.result?.reviewedCommit ?? latestCard.reviewedCommit,
			};
		}
	}
	return { runtime, card, reviewed: undefined };
}

function integrationFailure(reason, evidence = [], nextActions = []) {
	return {
		ok: false,
		reason,
		evidence: [...new Set([reason, ...evidence].filter(Boolean))],
		nextActions:
			nextActions.length > 0
				? nextActions
				: [
						"Keep the target branch unchanged, resolve the drift or workspace issue explicitly, then create a fresh implementer and independent reviewer Task Run",
					],
	};
}

function validateIntegrationBinding({ resolution, params }) {
	const runtime = resolution.runtime;
	const card = resolution.card ?? {};
	const reviewed = resolution.reviewed;
	if (!reviewed && resolution.ambiguity) {
		return integrationFailure(
			`Integration is ambiguous: ${resolution.ambiguity.reason}; exactly one approved independent review is required`,
			[`Ambiguous approved reviews: ${resolution.ambiguity.taskIds.join(", ")}`],
			["Integrate a specific reviewer Task Run/Run ID or create a single unambiguous approved review"],
		);
	}
	if (!reviewed) {
		return integrationFailure(
			"Integration requires an exact Reviewed Commit from an approved independent reviewer Task Run; unreviewed or rejected candidates are blocked",
			["No approved Reviewed Commit binding exists on this Task Run or its implementer Task Run"],
			["Run subagent action review with an independent reviewer Task Run and wait for an approved Reviewed Commit"],
		);
	}
	const sha = String(reviewed.sha ?? reviewed.commit?.sha ?? "").trim();
	if (!/^[0-9a-f]{40}$/i.test(sha)) {
		return integrationFailure("Reviewed Commit binding has no valid exact commit identity", [
			`Reviewed Commit sha is invalid: ${sha || "(missing)"}`,
		]);
	}
	const conclusion = reviewed.conclusion ?? reviewed.reviewConclusion;
	if (conclusion !== "approved") {
		return integrationFailure(
			`Integration only accepts an approved Reviewed Commit; recorded review conclusion is ${conclusion ?? "missing"}`,
			[`Reviewed Commit ${sha} does not carry an approved review conclusion`],
		);
	}
	if (reviewed.commit?.sha && reviewed.commit.sha !== sha) {
		return integrationFailure(
			`Reviewed Commit identity mismatch: top-level ${sha} does not match nested commit ${reviewed.commit.sha}`,
			[],
		);
	}
	const reviewer = reviewed.reviewer ?? {};
	if (
		reviewer.taskId !== card.taskId ||
		(reviewer.runId && reviewer.runId !== card.runId) ||
		card.role !== "reviewer"
	) {
		return integrationFailure(
			"Reviewed Commit binding is not owned by this independent reviewer Task Run",
			[
				`Reviewer binding ${reviewer.taskId ?? "unknown"}/${reviewer.runId ?? "unknown"} does not match ${card.taskId}/${card.runId}`,
			],
		);
	}
	if (reviewer.taskId === reviewed.implementer?.taskId || reviewer.runId === reviewed.implementer?.runId) {
		return integrationFailure("Self-reviewed candidates cannot be integrated", [
			"Reviewer and implementer Task Run identities must be distinct",
		]);
	}
	const implementerRuntime = findRuntime(runtime.scope, {
		taskId: reviewed.implementer?.taskId,
		runId: reviewed.implementer?.runId,
	});
	const implementerCard = implementerRuntime?.record?.card;
	if (!implementerRuntime || !implementerCard) {
		return integrationFailure(
			"Reviewed Commit binding failed: the implementer Task Run is not available in this Task Scope",
			[],
		);
	}
	if (implementerCard.role !== "implementer" || implementerCard.status !== "completed") {
		return integrationFailure(
			`Reviewed Commit binding failed: implementer Task Run ${implementerCard.taskId} is ${implementerCard.role}/${implementerCard.status}, not a completed implementer`,
			[],
		);
	}
	const candidate = implementerCard.result?.candidateCommit ?? implementerCard.candidateCommit;
	if (!candidate || candidate.sha !== sha) {
		return integrationFailure(
			`Reviewed Commit binding failed: commit ${sha} is not the exact completed implementer candidate`,
			[`Implementer candidate commit is ${candidate?.sha ?? "missing"}`],
		);
	}
	const baseState = {
		...(reviewed.baseState ?? {}),
		...(implementerCard.workspace?.baseState ?? {}),
	};
	const repositoryRootInput =
		reviewed.baseState?.repositoryRoot ??
		implementerCard.workspace?.repositoryRoot ??
		candidate.repositoryRoot ??
		card.workspace?.repositoryRoot;
	if (typeof repositoryRootInput !== "string" || !repositoryRootInput.trim()) {
		return integrationFailure("Reviewed Commit has no recorded target repository for Integration", []);
	}
	if (!fs.existsSync(repositoryRootInput) || !fs.statSync(repositoryRootInput).isDirectory()) {
		return integrationFailure(
			`Integration target repository does not exist: ${repositoryRootInput}`,
			[],
		);
	}
	const top = runGit(repositoryRootInput, ["rev-parse", "--show-toplevel"], { allowFailure: true });
	if (!top.ok || !top.stdout) {
		return integrationFailure(
			`Integration target is not a Git repository: ${repositoryRootInput}`,
			[top.stderr || ""],
		);
	}
	const repositoryRoot = path.resolve(top.stdout);
	const baseCommit = String(
		reviewed.baseState?.commit ?? implementerCard.workspace?.baseState?.commit ?? candidate.baseCommit ?? "",
	).trim();
	const baseBranchRaw = reviewed.baseState?.branch ?? implementerCard.workspace?.baseState?.branch;
	const baseBranch = typeof baseBranchRaw === "string" && baseBranchRaw.trim() ? baseBranchRaw.trim() : undefined;
	if (!/^[0-9a-f]{40}$/i.test(baseCommit)) {
		return integrationFailure(
			"Integration Base State has no valid recorded commit",
			[`Recorded Base State commit is ${baseCommit || "(missing)"}`],
		);
	}
	if (!baseBranch) {
		return integrationFailure(
			"Integration Base State has no declared target branch; detached target states cannot be integrated automatically",
			["Record the target branch in Base State before requesting integration"],
		);
	}

	const commitCheck = runGit(repositoryRoot, ["cat-file", "-e", `${sha}^{commit}`], {
		allowFailure: true,
	});
	if (!commitCheck.ok) {
		return integrationFailure(
			`Reviewed Commit ${sha} no longer exists in repository ${repositoryRoot}`,
			[],
		);
	}
	const treeResult = runGit(repositoryRoot, ["rev-parse", `${sha}^{tree}`], { allowFailure: true });
	if (!treeResult.ok || !treeResult.stdout) {
		return integrationFailure(`Reviewed Commit ${sha} has no readable tree identity`, []);
	}
	if (reviewed.commit?.tree && reviewed.commit.tree !== treeResult.stdout) {
		return integrationFailure(
			`Reviewed Commit tree identity mismatch for ${sha}`,
			[`Recorded tree ${reviewed.commit.tree} does not match actual tree ${treeResult.stdout}`],
		);
	}
	const recordedScope = reviewed.reviewScope;
	if (!recordedScope || typeof recordedScope.diffDigest !== "string" || !recordedScope.diffDigest) {
		return integrationFailure("Reviewed Commit has no bound review scope evidence", []);
	}
	let computedScope;
	try {
		computedScope = buildReviewScope(repositoryRoot, baseCommit, sha);
	} catch (error) {
		return integrationFailure(
			`Cannot verify Reviewed Commit scope from Base State ${baseCommit}..${sha}: ${error instanceof Error ? error.message : String(error)}`,
			[],
		);
	}
	if (
		computedScope.diffDigest !== recordedScope.diffDigest ||
		JSON.stringify(computedScope.changedFiles) !== JSON.stringify(recordedScope.changedFiles ?? [])
	) {
		return integrationFailure(
			`Reviewed Commit review scope drifted for ${sha}; exact reviewed content no longer matches`,
			[
				`Recorded diff digest ${recordedScope.diffDigest} differs from current diff digest ${computedScope.diffDigest}`,
			],
			["Request a fresh independent review of the exact candidate commit before integrating"],
		);
	}

	const rawTarget = typeof params.target === "string" ? params.target.trim() : "";
	let targetBranch = baseBranch;
	if (rawTarget) {
		const cwdForTarget = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
		const targetAsPath = path.isAbsolute(rawTarget) || rawTarget.startsWith(".");
		if (targetAsPath) {
			let resolvedTarget = path.resolve(cwdForTarget, rawTarget);
			try {
				resolvedTarget = fs.realpathSync(resolvedTarget);
			} catch {
				/* keep resolved path for comparison */
			}
			const resolvedRepo = (() => {
				try {
					return fs.realpathSync(repositoryRoot);
				} catch {
					return repositoryRoot;
				}
			})();
			if (resolvedTarget !== resolvedRepo) {
				return integrationFailure(
					`Integration target workspace ${rawTarget} does not match the recorded Base State repository ${repositoryRoot}`,
					[],
				);
			}
		} else {
			targetBranch = rawTarget.startsWith("refs/heads/")
				? rawTarget.slice("refs/heads/".length)
				: rawTarget;
			if (targetBranch !== baseBranch) {
				return integrationFailure(
					`Integration target branch ${targetBranch} does not match recorded Base State target branch ${baseBranch}`,
					[`Target branch drift: Base State was captured on ${baseBranch}`],
					["Integrate only into the declared Base State target branch or create a new Task Run on the intended target"],
				);
			}
		}
	}

	const branchRef = `refs/heads/${baseBranch}`;
	const currentBranch = runGit(repositoryRoot, ["symbolic-ref", "--short", "-q", "HEAD"], {
		allowFailure: true,
	});
	if (!currentBranch.ok || currentBranch.stdout !== baseBranch) {
		return integrationFailure(
			`Integration target branch drift: current branch ${currentBranch.ok ? currentBranch.stdout : "(detached)"} is not recorded Base State branch ${baseBranch}`,
			[`Working tree must have ${baseBranch} checked out for controlled Integration`],
		);
	}
	const branchHead = runGit(repositoryRoot, ["show-ref", "--verify", "--hash", branchRef], {
		allowFailure: true,
	});
	if (!branchHead.ok || !/^[0-9a-f]{40}$/i.test(branchHead.stdout)) {
		return integrationFailure(`Integration target branch ${baseBranch} no longer exists`, []);
	}
	const headResult = runGit(repositoryRoot, ["rev-parse", "HEAD"], { allowFailure: true });
	const currentHead = headResult.ok ? headResult.stdout : "";
	if (branchHead.stdout !== baseCommit || currentHead !== baseCommit) {
		let conflict = false;
		let conflictDetail = "";
		if (/^[0-9a-f]{40}$/i.test(branchHead.stdout)) {
			const mergeTree = runGit(
				repositoryRoot,
				["merge-tree", "--write-tree", branchHead.stdout, sha],
				{ allowFailure: true },
			);
			if (!mergeTree.ok) {
				conflict = true;
				conflictDetail = mergeTree.stderr || mergeTree.stdout || "merge-tree reported a conflict";
			}
		}
		const reason = conflict
			? `Integration blocked: target branch ${baseBranch} changed from Base State ${baseCommit} to ${branchHead.stdout} and conflicts with Reviewed Commit ${sha}; automatic rebase, merge, conflict resolution and force are disabled`
			: `Integration blocked: target branch ${baseBranch} Base State drift; branch is at ${branchHead.stdout} instead of recorded Base State ${baseCommit}`;
		return integrationFailure(
			reason,
			[
				`Recorded Base State commit ${baseCommit} on branch ${baseBranch}`,
				`Current branch ${baseBranch} commit ${branchHead.stdout}`,
				...(conflict ? [`Conflict detected between ${baseBranch} and ${sha}: ${conflictDetail}`] : []),
			],
			[
				"Do not rebase, merge, resolve conflicts or force-push automatically; resolve target drift explicitly with a fresh Task Run",
			],
		);
	}

	const status = runGit(repositoryRoot, ["status", "--porcelain"], { allowFailure: true });
	if (!status.ok) {
		return integrationFailure(
			`Cannot verify target workspace cleanliness: ${status.stderr || "git status failed"}`,
			[],
		);
	}
	const dirtyEntries = status.stdout ? status.stdout.split("\n").filter(Boolean) : [];
	if (dirtyEntries.length > 0) {
		const changedPaths = new Set((computedScope.changedFiles ?? []).map((entry) => entry.path));
		const overlapping = dirtyEntries.filter((line) => {
			const filePath = line.slice(3).trim().replace(/^"|"$/g, "");
			return changedPaths.has(filePath) || [...changedPaths].some((item) => filePath.endsWith(`/${item}`));
		});
		const reason =
			overlapping.length > 0
				? `Integration blocked: target workspace is not clean and local changes conflict with Reviewed Commit ${sha}: ${dirtyEntries.join("; ")}`
				: `Integration blocked: target workspace is not clean; Integration requires a clean working tree with no uncommitted or untracked changes: ${dirtyEntries.join("; ")}`;
		return integrationFailure(
			reason,
			dirtyEntries.map((entry) => `Dirty target workspace entry: ${entry}`),
			["Commit, stash or remove local target changes explicitly before attempting a fresh Integration"],
		);
	}

	if (sha === baseCommit) {
		return integrationFailure(
			`Reviewed Commit ${sha} does not advance target branch ${baseBranch} beyond Base State ${baseCommit}`,
			[],
		);
	}
	const ancestor = runGit(repositoryRoot, ["merge-base", "--is-ancestor", currentHead, sha], {
		allowFailure: true,
	});
	if (!ancestor.ok) {
		return integrationFailure(
			`Integration blocked: Reviewed Commit ${sha} is not a fast-forward descendant of ${baseBranch} at ${currentHead}; conflict or divergent history requires explicit handling`,
			["Automatic rebase, merge commits, conflict resolution and force updates are disabled"],
		);
	}

	return {
		ok: true,
		runtime,
		reviewed,
		implementerRuntime,
		implementerCard,
		candidate,
		repositoryRoot,
		baseState: {
			...(baseState ?? {}),
			kind: "git",
			commit: baseCommit,
			branch: baseBranch,
			repositoryRoot,
		},
		baseCommit,
		baseBranch,
		targetBranch,
		reviewedSha: sha,
		reviewedTree: treeResult.stdout,
		scope: computedScope,
		headBefore: currentHead,
	};
}

function markIntegrationBlocked(runtime, failure, sourceSession) {
	const existing = runtime.record.card ?? {};
	const now = nowIso();
	const preserveCompletedImplementer = existing.role === "implementer" && existing.status === "completed";
	for (const approval of runtime.record.approvals ?? []) {
		if (approval.status !== "pending" || approval.action !== "integrate") continue;
		approval.status = "superseded";
		approval.decidedAt = now;
		approval.decidedBy = normalizeSession(sourceSession);
		approval.reason = `Integration was blocked before execution: ${failure.reason}`;
	}
	const evidence = [...(existing.validation?.evidence ?? [])];
	for (const line of failure.evidence ?? [failure.reason]) pushUnique(evidence, line);
	const timestamp = nowIso();
	const integration = {
		status: "blocked",
		action: "integrate",
		reason: failure.reason,
		evidence: [...(failure.evidence ?? [failure.reason])],
		checkedAt: timestamp,
		...(existing.approval ? { approval: { ...existing.approval } } : {}),
	};
	const nextActions = failure.nextActions ?? [
		"Resolve the blocked Integration reason before creating a fresh Task Run",
	];
	runtime.record.card = {
		...existing,
		status: preserveCompletedImplementer ? existing.status : "blocked",
		integration,
		validation: preserveCompletedImplementer
			? existing.validation
			: { ...(existing.validation ?? {}), passed: false, evidence },
		limitations: [
			...new Set([...(existing.limitations ?? []), "Integration was blocked; target branch was not modified"]),
		],
		nextActions: preserveCompletedImplementer ? existing.nextActions : nextActions,
		...(preserveCompletedImplementer ? {} : { reason: failure.reason }),
		updatedAt: timestamp,
	};
	persistRecord(runtime);
	auditAction(runtime, "integrate:blocked", sourceSession);
	notifyWaiters(runtime);
	return cardView(
		runtime,
		preserveCompletedImplementer
			? {
					status: "blocked",
					reason: failure.reason,
					integration,
					nextActions,
				}
			: {},
	);
}

function executeIntegration(binding, runtime, approval, sourceSession, credential) {
	const credentialCheck = verifyConsumedApprovalCredential(runtime, approval, credential, {
		action: "integrate",
		target: approval.target,
	});
	if (!credentialCheck.ok) {
		return integrationFailure(credentialCheck.reason, [credentialCheck.reason]);
	}
	const {
		reviewed,
		repositoryRoot,
		baseCommit,
		baseBranch,
		targetBranch,
		reviewedSha: sha,
		reviewedTree,
		scope,
		headBefore,
	} = binding;
	const merge = runGit(repositoryRoot, ["merge", "--ff-only", "--no-edit", sha], {
		allowFailure: true,
	});
	if (!merge.ok) {
		const after = runGit(repositoryRoot, ["rev-parse", "HEAD"], { allowFailure: true });
		const detail = merge.stderr || merge.stdout || "git merge --ff-only failed";
		return integrationFailure(
			`Integration failed without rebasing, merging or forcing target branch ${baseBranch}: ${detail}`,
			[
				`Target branch ${baseBranch} before Integration: ${headBefore}`,
				`Target branch ${baseBranch} after failed Integration: ${after.ok ? after.stdout : "unknown"}`,
				"Automatic rebase, merge commit, conflict resolution and force updates are disabled",
			],
		);
	}
	const afterHead = runGit(repositoryRoot, ["rev-parse", "HEAD"], { allowFailure: true });
	const actualSha = afterHead.ok ? afterHead.stdout : "";
	if (actualSha !== sha) {
		return integrationFailure(
			`Integration did not result in the exact Reviewed Commit ${sha}; target branch ${baseBranch} is at ${actualSha || "unknown"}`,
			["Exact Reviewed Commit identity must be preserved after Integration"],
		);
	}
	const actualBranch = runGit(repositoryRoot, ["symbolic-ref", "--short", "-q", "HEAD"], {
		allowFailure: true,
	});
	const actualTree = runGit(repositoryRoot, ["rev-parse", `${actualSha}^{tree}`], {
		allowFailure: true,
	});
	const actualTreeSha = actualTree.ok ? actualTree.stdout : reviewedTree;
	const now = nowIso();
	const evidence = [
		`Reviewed Commit ${sha} verified: tree ${reviewedTree}; review scope Base State ${baseCommit}..${sha}, diff digest ${scope.diffDigest}`,
		`Integration preflight verified recorded Base State ${baseCommit} on branch ${baseBranch} and a clean target workspace`,
		`Integrated exact Reviewed Commit ${sha} into ${targetBranch} at ${repositoryRoot} via fast-forward only (no rebase, merge commit, conflict resolution or force)`,
		`Target branch ${targetBranch} moved from Base State ${baseCommit} to target commit ${actualSha} (tree ${actualTreeSha})`,
		`Run Workspace preserved for audit: ${runtime.record.card?.workspace?.worktree ?? "(none)"}`,
		`Single-use approval credential consumed inside Supervisor for request ${approval.requestId}`,
	];
	const integration = {
		status: "completed",
		action: "integrate",
		target: targetBranch,
		targetBranch,
		branch: targetBranch,
		workspace: repositoryRoot,
		repositoryRoot,
		baseState: { ...binding.baseState },
		baseStateCommit: baseCommit,
		reviewedCommitSha: sha,
		reviewedCommit: {
			sha,
			tree: reviewedTree,
			branch: reviewed.commit?.branch,
			baseCommit,
			conclusion: "approved",
			reviewScope: { ...scope },
		},
		targetCommit: {
			sha: actualSha,
			commitSha: actualSha,
			commitId: actualSha,
			tree: actualTreeSha,
			branch: actualBranch.ok && actualBranch.stdout ? actualBranch.stdout : targetBranch,
		},
		commit: {
			sha: actualSha,
			tree: actualTreeSha,
			branch: actualBranch.ok && actualBranch.stdout ? actualBranch.stdout : targetBranch,
		},
		commitSha: actualSha,
		targetCommitSha: actualSha,
		targetLocation: repositoryRoot,
		previousCommit: headBefore,
		fastForward: true,
		autoRebase: false,
		autoMerge: false,
		conflictResolution: false,
		forcePush: false,
		runWorkspacePreserved: true,
		worktree: runtime.record.card?.workspace?.worktree ?? null,
		approvalRequestId: approval.requestId,
		approvalParametersDigest: approval.parametersDigest,
		decidedBy: normalizeSession(sourceSession),
		evidence,
		validation: {
			validator: "integration-v1",
			passed: true,
			evidence: [...evidence],
		},
		integratedAt: now,
		executedAt: now,
	};
	return { ok: true, integration, evidence };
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
		const summaryOnlyMode = parseSummaryOnlyParam(params);
		const parameters = {
			action: "cleanup",
			taskId: runtime.taskId,
			runId: runtime.record.card.runId,
			target,
			...(summaryOnlyMode ? { summaryOnly: true } : {}),
		};
		createApprovalRequest(runtime, {
			action: "cleanup",
			sideEffect: "controlled-delivery",
			target,
			summary: `Cleanup Task Run artifacts and persistent session for ${runtime.taskId}/${runtime.record.card.runId}`,
			impact: summaryOnlyMode
				? "Removes Supervisor-owned logs, session, Run Workspace and detailed inputs while retaining only Task status and final summary; never touches delivered project targets."
				: "Removes Supervisor-owned Run artifacts, session and staged workspace; retains Task record summary and never touches delivered project targets.",
			parameters,
			sourceSession,
			previousStatus,
		});
		return cardView(runtime);
	}
	if (action === "promote") {
		auditAction(runtime, "apply:promote", sourceSession);
		return handlePromote(runtime, params, sourceSession);
	}
	if (action === "integrate") {
		auditAction(runtime, "apply:integrate", sourceSession);
		const binding = validateIntegrationBinding({ resolution: resolveReviewedCommitRuntime(runtime, scope), params });
		if (!binding.ok) {
			const ownerRuntime = resolveReviewedCommitRuntime(runtime, scope).runtime ?? runtime;
			return markIntegrationBlocked(ownerRuntime, binding, sourceSession);
		}
		const owner = binding.runtime;
		if (owner.taskId !== runtime.taskId) {
			auditAction(owner, "apply:integrate", sourceSession);
		}
		const existing = owner.record.card;
		const previousStatus =
			existing.status === "awaiting-approval"
				? owner.record.previousStatus ?? "completed"
				: existing.status || "completed";
		const parameters = {
			action: "integrate",
			taskId: owner.taskId,
			runId: existing.runId,
			reviewedCommitSha: binding.reviewedSha,
			targetBranch: binding.targetBranch,
			repositoryRoot: binding.repositoryRoot,
			baseStateCommit: binding.baseCommit,
			reviewScopeDigest: binding.scope.diffDigest,
		};
		createApprovalRequest(owner, {
			action: "integrate",
			sideEffect: "controlled-delivery",
			target: binding.targetBranch,
			summary: `Integrate exact Reviewed Commit ${binding.reviewedSha} into branch ${binding.targetBranch} at ${binding.repositoryRoot}`,
			impact: `Fast-forwards ${binding.targetBranch} from Base State ${binding.baseCommit} to Reviewed Commit ${binding.reviewedSha}; preserves the Run Workspace and does not rebase, create merge commits, resolve conflicts, or force-push.`,
			parameters,
			sourceSession,
			previousStatus,
		});
		return cardView(owner);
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
		approval.sideEffect !== card.sideEffect ||
		approval.action !== card.approval?.action ||
		approval.requestId !== card.approval?.requestId ||
		approval.target !== card.approval?.target ||
		approval.parametersDigest !== card.approval?.parametersDigest
	) {
		return cardView(runtime, { reason: "Approval request binding no longer matches this Task Run" });
	}
	if (approval.parameters && digestValue(approval.parameters) !== approval.parametersDigest) {
		return cardView(runtime, { reason: "Approval request parameter digest does not match" });
	}
	// Mint a single-use credential only on confirmed approval. It is bound to
	// Task Run/generation/action/target/parameter digest/expiry and consumed at
	// the side-effect boundary; the raw secret is never persisted or returned.
	const credential = mintApprovalCredential(runtime, approval);
	const consumed = consumeApprovalCredential(runtime, approval, credential, sourceSession);
	if (!consumed.ok) {
		return cardView(runtime, { status: "blocked", reason: consumed.reason });
	}

	if (approval.action === "promote") {
		return executePromotion(runtime, approval, sourceSession, credential);
	}

	if (approval.action === "cleanup") {
		const credentialCheck = verifyConsumedApprovalCredential(runtime, approval, credential, {
			action: "cleanup",
			target: approval.parameters?.target,
		});
		if (!credentialCheck.ok) {
			return cardView(runtime, { status: "blocked", reason: credentialCheck.reason });
		}
		const summaryOnlyMode = Boolean(approval.parameters?.summaryOnly);
		const cleanup = performCleanupArtifacts(runtime, sourceSession, {
			trigger: "explicit",
			mode: summaryOnlyMode ? "summary-only" : "full",
			approvalRequestId: approval.requestId,
		});
		if (summaryOnlyMode) {
			runtime.record.summaryOnly = true;
			runtime.record.summaryPruned = true;
			applySummaryOnlyPrivacy(runtime);
		}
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
			...(summaryOnlyMode ? { summaryOnly: true } : {}),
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

	if (approval.action === "integrate") {
		const approvedParameters = approval.parameters ?? {};
		const binding = validateIntegrationBinding({
			resolution: resolveReviewedCommitRuntime(runtime, runtime.scope),
			params: { target: approvedParameters.targetBranch },
		});
		const bindingMismatch =
			!binding.ok
				? undefined
				: binding.reviewedSha !== approvedParameters.reviewedCommitSha ||
					binding.targetBranch !== approvedParameters.targetBranch ||
					binding.repositoryRoot !== approvedParameters.repositoryRoot ||
					binding.baseCommit !== approvedParameters.baseStateCommit ||
					(binding.scope?.diffDigest ?? "") !== (approvedParameters.reviewScopeDigest ?? "");
		if (!binding.ok) {
			return markIntegrationBlocked(runtime, binding, sourceSession);
		}
		if (bindingMismatch) {
			return markIntegrationBlocked(
				runtime,
				integrationFailure(
					"Integration preflight changed after approval; the approved target or Reviewed Commit no longer matches the current Base State binding",
					[
						`Approved target ${approvedParameters.targetBranch} at Base State ${approvedParameters.baseStateCommit} for ${approvedParameters.reviewedCommitSha}`,
						`Current binding target ${binding.targetBranch} at Base State ${binding.baseCommit} for ${binding.reviewedSha}`,
					],
					["Request a fresh approval for the current exact Reviewed Commit and Base State"],
				),
				sourceSession,
			);
		}
		const credentialCheck = verifyConsumedApprovalCredential(runtime, approval, credential, {
			action: "integrate",
			target: approvedParameters.targetBranch,
		});
		if (!credentialCheck.ok) {
			return cardView(runtime, { status: "blocked", reason: credentialCheck.reason });
		}
		const executed = executeIntegration(binding, binding.runtime, approval, sourceSession, credential);
		if (!executed.ok) {
			return markIntegrationBlocked(runtime, executed, sourceSession);
		}
		const existing = runtime.record.card;
		const evidence = [...(existing.validation?.evidence ?? [])];
		for (const line of executed.evidence) pushUnique(evidence, line);
		const previous =
			approval.previousStatus && approval.previousStatus !== "awaiting-approval"
				? approval.previousStatus
				: runtime.record.previousStatus && runtime.record.previousStatus !== "awaiting-approval"
					? runtime.record.previousStatus
					: "completed";
		const integration = executed.integration;
		const integrationCommitRef = {
			ref: `commit:${integration.targetCommit.sha}`,
			id: integration.targetCommit.sha,
			type: "commit",
			sha: integration.targetCommit.sha,
			branch: integration.targetBranch,
			repositoryRoot: integration.repositoryRoot,
			source: "integration",
			taskId: runtime.taskId,
			runId: existing.runId,
		};
		const commits = mergeByRef(existing.commits ?? existing.result?.commits ?? [], [integrationCommitRef]);
		const updated = {
			...existing,
			status: previous,
			sideEffect: approval.sideEffect,
			approval: publicApprovalView(approval),
			integration,
			commits,
			result: {
				...(existing.result ?? {}),
				commits: cloneJson(commits),
				integration: cloneJson(integration),
			},
			validation: {
				...(existing.validation ?? {}),
				passed: true,
				evidence,
			},
			limitations: existing.limitations ?? [],
			nextActions: [
				"Run Workspace and candidate branch were preserved; use subagent_apply cleanup to remove Supervisor-owned artifacts after inspection",
			],
			updatedAt: nowIso(),
		};
		delete updated.reason;
		runtime.record.card = updated;
		delete runtime.record.previousStatus;
		persistRecord(runtime);
		auditAction(runtime, "integrate:executed", sourceSession);
		notifyWaiters(runtime);
		return cardView(runtime);
	}

	if (approval.action === "run") {
		const credentialCheck = verifyConsumedApprovalCredential(runtime, approval, credential, {
			action: "run",
			target: approval.target,
		});
		if (!credentialCheck.ok) {
			return cardView(runtime, { status: "blocked", reason: credentialCheck.reason });
		}
		const existing = runtime.record.card;
		const evidence = [...(existing.validation?.evidence ?? [])];
		pushUnique(
			evidence,
			`Approved ${approval.sideEffect} side effect in active Pi UI; single-use credential consumed and Task Run started`,
		);
		const updated = {
			...existing,
			status: "queued",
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
		const taskPrompt = buildTaskPrompt(
			typeof input.task === "string" ? input.task : "",
			existing.dependencies ?? [],
			Array.isArray(input.dependencyReferences) ? input.dependencyReferences : [],
		);
		const prompt = input.reviewContext ? buildReviewPrompt(taskPrompt, input.reviewContext) : taskPrompt;
		enqueueRun(runtime, input, prompt);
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
	runtime.lastControlResult = undefined;
	requestRuntimeControl(runtime, "pause", sourceSession);
	const outcome = await waitForPauseOutcome(runtime, 30_000);
	if (outcome?.ok) return cardView(runtime);
	return cardView(runtime, {
		reason: outcome?.reason ?? "Pause could not be confirmed; Task Run remains running",
		pause: { ok: false, reason: outcome?.reason ?? "Pause failed" },
	});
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
		status: "queued",
		role: existing.role,
		model: existing.model ?? model,
		provider: existing.provider,
		providerView: existing.providerView,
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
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
	enqueueRun(runtime, resumeInput, prompt);
	return cardView(runtime);
}

async function handleCancel(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "cancel");
	auditAction(runtime, "cancel", sourceSession);
	const status = runtime.record.card.status;
	if (TERMINAL_STATUSES.has(status) && status !== "orphaned") {
		return cardView(runtime, { reason: `Cannot cancel ${status} Task Run; it is already terminal` });
	}
	if (status === "orphaned") {
		return finalizeTerminated(runtime, runtime.executor, runtime.record.input ?? {}, {
			kind: "cancelled",
			previousStatus: "orphaned",
		});
	}
	if (status === "queued" || runtime.queueEntry) {
		removeFromWorkspaceQueue(runtime);
		activeTaskIds.delete(runtime.taskId);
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
	appendReadAudit(runtime, "status", sourceSession);
	const card = cardView(runtime);
	pruneTasksCache();
	return card;
}

async function handleAwait(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	if (!runtime) return notFoundCard(scope, params, "await");
	if (!params.internal) appendReadAudit(runtime, "await", sourceSession);
	const timeoutMs = parseTimeoutMs(params);
	const { timedOut } = await waitForTerminal(runtime, timeoutMs);
	const card = cardView(runtime, timedOut ? { timedOut: true } : {});
	pruneTasksCache();
	return card;
}

function handleList(params) {
	const scope = makeScope(params.cwd);
	const sourceSession = normalizeSession(params.sourceSession);
	const runtimes = loadScopeRuntimes(scope);
	for (const runtime of runtimes) {
		appendReadAudit(runtime, "list", sourceSession);
	}
	const tasks = runtimes.map((runtime) => cardView(runtime));
	pruneTasksCache();
	return {
		tasks,
		count: tasks.length,
		scope: { workspaceIdentity: scope.workspaceIdentity },
	};
}

function handlePin(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	const action = typeof params.action === "string" ? params.action : "pin";
	if (!runtime) return notFoundCard(scope, params, action);
	let pinned;
	if (action === "unpin") pinned = false;
	else pinned = parseBooleanParam(params.pin ?? params.pinned) ?? true;
	runtime.record.pinned = Boolean(pinned);
	runtime.record.card = { ...runtime.record.card, pinned: Boolean(pinned) };
	auditAction(runtime, pinned ? "pin" : "unpin", sourceSession);
	return cardView(runtime);
}

function handleSummaryOnly(params) {
	const scope = makeScope(params.cwd);
	const runtime = findRuntime(scope, params);
	const sourceSession = normalizeSession(params.sourceSession);
	const action = typeof params.action === "string" ? params.action : "summary-only";
	if (!runtime) return notFoundCard(scope, params, action);
	const parsed = parseBooleanParam(params.summaryOnly ?? params["summary-only"] ?? params.enabled);
	const summaryOnly = parsed !== undefined ? parsed : true;
	runtime.record.summaryOnly = summaryOnly;
	runtime.record.card = { ...runtime.record.card, summaryOnly };
	if (summaryOnly) runtime.record.summaryPruned = false;
	auditAction(runtime, summaryOnly ? "summary-only" : "summary-full", sourceSession);
	if (summaryOnly) {
		applyRetentionPoliciesForRuntime(runtime, { sourceSession, now: Date.now() });
	}
	return cardView(runtime);
}

function handleProviders(params) {
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const result = listRegistry({
		agentDir,
		cwd,
		roleName: typeof params.role === "string" ? params.role : undefined,
		bundle: typeof params.bundle === "string" ? params.bundle : undefined,
		capability: params.capability,
		capabilities: params.capabilities,
	});
	const config = loadSubagentConfig({ agentDir, cwd });
	return {
		...result,
		projectConfig: { ...(result.projectConfig ?? getProjectConfigStatus({ agentDir, cwd })), audit: readConfigAudit(agentDir) },
		config: publicConfigView(config),
	};
}

function handleProjectConfigStatus(params) {
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	return getProjectConfigStatus({ agentDir, cwd });
}

function handleProjectConfigDecision(params) {
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	return recordProjectConfigDecision({
		agentDir,
		cwd,
		trusted: params.trusted === true,
		files: Array.isArray(params.files) ? params.files : undefined,
		sourceSession: normalizeSession(params.sourceSession),
	});
}

function handleHandshake(params) {
	const clientProtocol = params?.protocol;
	const clientBuildId = params?.buildId;
	return {
		protocol: PROTOCOL_VERSION,
		buildId: BUILD_ID,
		pid: process.pid,
		agentDir,
		activeTasks: activeTaskSummaries(),
		compatible: Number(clientProtocol) === Number(PROTOCOL_VERSION) && clientBuildId === BUILD_ID,
		clientProtocol,
		clientBuildId,
	};
}

const IDENTITY_REQUIRED_METHODS = new Set([
	"providers",
	"run",
	"review",
	"start",
	"status",
	"await",
	"list",
	"pause",
	"resume",
	"cancel",
	"pin",
	"unpin",
	"summary-only",
	"apply",
	"approve",
	"reject",
	"project-config-status",
	"project-config-decision",
	"register-ui-grant",
]);

function assertRequestIdentity(request) {
	if (!IDENTITY_REQUIRED_METHODS.has(request.method)) return;
	if (Number(request.protocol) === Number(PROTOCOL_VERSION) && request.buildId === BUILD_ID) return;
	throw Object.assign(
		new Error(
			`Supervisor protocol/build mismatch: running Supervisor has protocol ${PROTOCOL_VERSION} build ${BUILD_ID}, ` +
				`request has protocol ${request.protocol} build ${request.buildId}; refusing ${request.method}.`,
		),
		{ code: "protocol_mismatch" },
	);
}

async function handleRequest(request, socket) {
	if (request.method === "handshake") {
		return handleHandshake(request.params ?? {});
	}
	assertRequestIdentity(request);
	if (request.method === "register-ui-grant") {
		return registerUiGrant(request.params ?? {}, request, socket);
	}
	if (request.method === "approve" || request.method === "reject") {
		verifyAndConsumeUiGrant(request.params ?? {}, request, socket);
	}
	if (["run", "start", "review", "resume", "cancel"].includes(request.method)) {
		scheduleQueued();
	}
	switch (request.method) {
		case "ping":
			return {
				protocol: PROTOCOL_VERSION,
				buildId: BUILD_ID,
				pid: process.pid,
				agentDir,
				activeTasks: activeTaskSummaries(),
			};
		case "providers":
			return handleProviders(request.params ?? {});
		case "project-config-status":
			return handleProjectConfigStatus(request.params ?? {});
		case "project-config-decision":
			return handleProjectConfigDecision(request.params ?? {});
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
		case "pin":
			return handlePin({ ...(request.params ?? {}), action: "pin" });
		case "unpin":
			return handlePin({ ...(request.params ?? {}), action: "unpin" });
		case "summary-only":
			return handleSummaryOnly(request.params ?? {});
		case "apply":
			return await handleApply(request.params ?? {});
		case "sweep":
			return sweepExpiredTasks({ sourceSession: request.params?.sourceSession ?? "automatic-retention" });
		case "approve":
			return await handleApprove(request.params ?? {});
		case "reject":
			return await handleReject(request.params ?? {});
		case "shutdown": {
			const active = activeTaskSummaries();
			if (active.length > 0) {
				throw Object.assign(
					new Error(
						`Refusing to shut down Supervisor with active Task Runs: ${active
							.map((task) => `${task.taskId}/${task.runId}`)
							.join(", ")}`,
					),
					{ code: "active_tasks" },
				);
			}
			setImmediate(() => shutdown());
			return { ok: true };
		}
		default:
			throw Object.assign(new Error(`Unknown Supervisor method: ${request.method}`), { code: "method_not_found" });
	}
}

const MUTATING_METHODS = new Set([
	"run",
	"review",
	"start",
	"pause",
	"resume",
	"cancel",
	"pin",
	"unpin",
	"summary-only",
	"apply",
	"approve",
	"reject",
	"sweep",
]);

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
			.then(() => handleRequest(request, socket))
			.then((result) => {
				if (MUTATING_METHODS.has(request.method)) {
					try {
						sweepExpiredTasks({ sourceSession: normalizeSession(request.params?.sourceSession) });
						pruneTasksCache();
					} catch {
						/* event-driven retention sweep is best effort */
					}
				}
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
	try {
		sweepExpiredTasks({ sourceSession: "automatic-retention" });
	} catch {
		/* startup retention sweep is best effort */
	}
	// Retention is event-driven on mutating actions plus a low-frequency
	// background sweep; reads (status/list/await) never delete or rewrite state.
	const retentionTimer = setInterval(() => {
		try {
			sweepExpiredTasks({ sourceSession: "automatic-retention" });
			pruneTasksCache();
		} catch {
			/* periodic retention sweep is best effort */
		}
	}, 10 * 60 * 1000);
	retentionTimer.unref?.();
	touchIdle();
});
