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

import { execFileSync, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { BUILTIN_ROLES, collectRequestedCapabilities, listRegistry, resolveProviderSelection } from "./capabilities.mjs";
import { currentIdentity } from "./identity.mjs";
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
const RECOVERY_HEARTBEAT_MS = 120;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_CONTROL_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;
const CANCEL_GRACE_MS = 5_000;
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
	workspace,
	output,
	validation,
	limitations,
	nextActions,
	reason,
	sourceSession,
	createdAt,
	updatedAt,
}) {
	const timestamp = nowIso();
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
		workspace,
		result: {
			output: output ?? "",
			references: workspace.sessionFile ? [workspace.sessionFile] : [],
		},
		validation: validation ?? { validator: "minimal-read-only-v1", passed: false, evidence: [] },
		limitations: limitations ?? [],
		nextActions: nextActions ?? [],
		...(reason ? { reason } : {}),
		...(sourceSession ? { sourceSession } : {}),
		createdAt: createdAt ?? timestamp,
		updatedAt: updatedAt ?? timestamp,
	};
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
		recoveryAttempted: false,
		recoveryEvidence: undefined,
		heartbeatSeq: 0,
		heartbeatTimer: undefined,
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
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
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
		card: parsed.card ?? {},
		audit: Array.isArray(parsed.audit) ? parsed.audit : [],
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
	return {
		...card,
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
	recoveredEvidence,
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
		strategy: existing.strategy ?? "read-only",
		cwd: existing.cwd ?? input?.cwd ?? process.cwd(),
	};
	const sessionFile = existing.sessionFile ?? exec?.resolveSessionFile();
	if (sessionFile) workspace.sessionFile = sessionFile;
	return workspace;
}

function pushUnique(list, value) {
	if (value && !list.includes(value)) list.push(value);
}

function finalizeNormal(runtime, exec, input, outcome) {
	const existing = runtime.record.card;
	const workspace = cardWorkspace(runtime, input, exec);
	const sessionFile = workspace.sessionFile;
	const finalText = outcome.finalText ?? "";
	const failureReason = outcome.failureReason;
	const evidence = [...(existing.validation?.evidence ?? [])].filter((line) => /Recovery Evidence/i.test(String(line)));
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

	const validationPassed =
		!failureReason &&
		Boolean(finalText.trim()) &&
		Boolean(sessionFile && fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0);

	let status = failureReason ? "failed" : "completed";
	let reason = failureReason;
	if (status === "completed" && !validationPassed) {
		status = "blocked";
		reason = `Result Validator rejected the Task Run: ${limitations.join("; ") || "missing evidence"}`;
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
		workspace,
		output: finalText,
		validation: {
			validator: "minimal-read-only-v1",
			passed: validationPassed,
			evidence,
		},
		limitations,
		nextActions:
			status === "completed"
				? []
				: [
						status === "blocked"
							? "Resolve the blocked reason before retrying"
							: "Inspect the run evidence; retry creates a new Task Run",
					],
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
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
		workspace,
		output: existing.result?.output || exec?.getPartialText?.() || "",
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Inspect the failure reason and start a new Task Run"],
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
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
		workspace,
		output,
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Use resume to continue this Task Run"],
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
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
		workspace,
		output: partial,
		validation: { validator: "minimal-read-only-v1", passed: false, evidence },
		limitations,
		nextActions: ["Create a new Task Run to redo this work"],
		reason,
		sourceSession: existing.sourceSession,
		createdAt: existing.createdAt,
	});
	persistRecord(runtime);
	persistTerminalRecovery(runtime, exec, runtime.record.card);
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
			stopRecoveryHeartbeat(runtime);
			activeTaskIds.delete(runtime.taskId);
			notifyWaiters(runtime);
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

	const roleProfile = BUILTIN_ROLES[input.role];
	const provider = input?.selection?.provider ?? runtime.record.input?.selection?.provider;
	if (!roleProfile) throw new Error(`Unknown Role Profile: ${input.role}`);
	if (!input.model) throw new Error("No model selected for the Delegated Task");

	const timeoutMs = resolveRunTimeoutMs(input);
	const deadlineAt = Date.now() + Math.max(0, timeoutMs);
	let timeoutTimer;
	let exec;

	try {
		exec = createRpcExecutor({
			runAgentDir: agentDir,
			cwd: input.cwd,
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

		timeoutTimer = setTimeout(
			() => requestRuntimeControl(runtime, "timeout"),
			Math.max(0, deadlineAt - Date.now()),
		);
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
	const exec = createRpcExecutor({
		runAgentDir: agentDir,
		cwd: input.cwd,
		model: input.model,
		roleProfile: BUILTIN_ROLES[input.role],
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
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		workspace: {
			...(existing.workspace ?? { cwd: input.cwd, strategy: "read-only" }),
			...(evidence.session?.file ? { sessionFile: evidence.session.file } : {}),
		},
		output: existing.result?.output ?? "",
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
			notifyWaiters(runtime);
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

function createTaskRun(params, action) {
	const roleName = typeof params.role === "string" && params.role ? params.role : "scout";
	const task = typeof params.task === "string" ? params.task : "";
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const model = params.model;
	const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;
	const sourceSession = normalizeSession(params.sourceSession);
	const rawTimeout = params.timeoutMs ?? params.timeout;
	const timeoutMs =
		rawTimeout !== undefined && rawTimeout !== null ? parseTimeoutMs({ timeoutMs: rawTimeout }) : undefined;
	const roleProfile = BUILTIN_ROLES[roleName];

	const scope = makeScope(cwd);
	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: roleProfile?.workspaceStrategy ?? "read-only", cwd };
	const timeoutFields = timeoutMs !== undefined ? { timeoutMs } : {};

	const blocked = validateTaskParams({ roleName, task, model, cwd });
	if (blocked) {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			workspace: baseWorkspace,
			validation: {
				validator: "minimal-read-only-v1",
				passed: false,
				evidence: [blocked.reason],
			},
			limitations: ["Task did not complete"],
			nextActions: blocked.nextActions,
			reason: blocked.reason,
			sourceSession,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: { ...params, cwd, ...timeoutFields },
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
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
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			bundle: selection.bundle,
			capabilities: selection.requiredCapabilities,
			candidates: selection.candidates,
			requestedProvider: selection.requestedProvider ?? requestedProvider,
			workspace: baseWorkspace,
			validation: {
				validator: "capability-provider-preflight-v1",
				passed: false,
				evidence: [...new Set(evidence)],
			},
			limitations: ["Task Run was blocked before Executor start"],
			nextActions: selection.nextActions ?? ["Use action providers to inspect the Provider Registry"],
			reason: selection.reason,
			sourceSession,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: {
				...params,
				cwd,
				...timeoutFields,
				selection: {
					requiredCapabilities: selection.requiredCapabilities,
					bundle: selection.bundle,
					requestedProvider: selection.requestedProvider ?? requestedProvider,
				},
			},
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	}

	const provider = selection.provider;
	const providerView = selection.providerView;
	const card = makeCard({
		taskId,
		runId,
		status: "running",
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
		workspace: baseWorkspace,
		validation: {
			validator: "capability-provider-preflight-v1",
			passed: false,
			evidence: [
				"Task Run started in background",
				`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
			],
		},
		nextActions: ["Use status or await to observe this Task Run"],
		sourceSession,
	});
	const input = {
		...params,
		cwd,
		...timeoutFields,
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
	};
	const runtime = registerRuntime(scope, taskId, record);
	auditAction(runtime, action, sourceSession);
	startRunLoop(runtime, input, task);
	return runtime;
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
		workspace: { ...workspace, strategy: workspace.strategy ?? "read-only", cwd },
		output: existing.result?.output ?? "",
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
		model,
		thinkingLevel: input.thinkingLevel,
	};
	startRunLoop(runtime, resumeInput, RESUME_PROMPT);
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
	const runPromise = runtime.runPromise;
	if (status === "running" && runPromise) {
		requestRuntimeControl(runtime, "cancel");
		await runPromise;
		return cardView(runtime);
	}
	return finalizeTerminated(runtime, runtime.executor, runtime.record.input ?? {}, {
		kind: "cancelled",
		previousStatus: status,
	});
}

async function handleRun(params) {
	const runtime = createTaskRun(params, "run");
	if (!TERMINAL_STATUSES.has(runtime.record.card.status)) {
		await waitForTerminal(runtime, undefined);
	}
	return cardView(runtime);
}

function handleStart(params) {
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
	"start",
	"status",
	"await",
	"list",
	"pause",
	"resume",
	"cancel",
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

async function handleRequest(request) {
	if (request.method === "handshake") {
		return handleHandshake(request.params ?? {});
	}
	assertRequestIdentity(request);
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
		case "run":
			return await handleRun(request.params ?? {});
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
