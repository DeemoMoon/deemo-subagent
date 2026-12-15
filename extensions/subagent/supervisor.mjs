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

import { spawn } from "node:child_process";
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
	formatModelRef,
	loadModelRegistry,
	loadSubagentConfig,
	modelAllowedByList,
	normalizeModelRef,
	publicConfigView,
} from "./config.mjs";

const PROTOCOL_VERSION = 1;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_CONTROL_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;
const CANCEL_GRACE_MS = 5_000;
const RESUME_PROMPT = "Continue the paused task from where it stopped.";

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

// Scheduler state: active Executors count against the per-workspace and
// per-Supervisor slots; queued Task Runs are FIFO within a workspace and
// round-robin across workspaces.
const activeRunsByTask = new Map();
const queuedByWorkspace = new Map();
const workspaceOrder = [];
let lastServedWorkspace;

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
		queueEntry: undefined,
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
	delegationDepth,
	taskId,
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
	if (Number.isFinite(delegationDepth)) {
		childEnv.PI_SUBAGENT_DELEGATION_DEPTH = String(delegationDepth);
	}
	if (typeof taskId === "string" && taskId) childEnv.PI_SUBAGENT_TASK_ID = taskId;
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
	let totalTokens = 0;
	let assistantTurns = 0;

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
		getUsage: () => ({ totalTokens, assistantTurns }),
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
	const configured = Number(input?.effectiveConfig?.timeoutMs);
	if (Number.isFinite(configured) && configured > 0) return configured;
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
	const rawFinalText = outcome.finalText ?? "";
	let finalText = rawFinalText;
	const failureReason = outcome.failureReason;
	const evidence = [...(existing.validation?.evidence ?? [])];
	const limitations = [...(existing.limitations ?? [])];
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

	const validationPassed =
		!failureReason &&
		!budgetFailure &&
		Boolean(finalText.trim()) &&
		Boolean(sessionFile && fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0);

	let status = failureReason ? "failed" : budgetFailure ? "blocked" : "completed";
	let reason = failureReason ?? budgetFailure;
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
	notifyWaiters(runtime);
	return cardView(runtime);
}

async function pauseExecutor(runtime, exec) {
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
			activeTaskIds.delete(runtime.taskId);
			activeRunsByTask.delete(runtime.taskId);
			notifyWaiters(runtime);
			scheduleQueued();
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

	const roleProfiles = loadRoleProfiles({ agentDir, cwd: input.cwd });
	const roleProfile =
		input.roleProfile ??
		roleProfiles[input.role] ??
		BUILTIN_ROLES[input.role];
	const provider = input?.selection?.provider ?? runtime.record.input?.selection?.provider;
	if (!roleProfile) throw new Error(`Unknown Role Profile: ${input.role}`);
	if (!input.model) throw new Error("No model selected for the Delegated Task");

	const timeoutMs = resolveRunTimeoutMs(input);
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
			delegationDepth: input.delegationDepth ?? 1,
			taskId: runtime.taskId,
		});
		runtime.executor = exec;

		if (runtime.controlRequested) {
			return await handleControlOutcome(runtime, exec, input, runtime.controlRequested, timeoutMs);
		}

		timeoutTimer = setTimeout(() => requestRuntimeControl(runtime, "timeout"), Math.max(0, timeoutMs));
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

function createTaskRun(params, action) {
	const roleName = typeof params.role === "string" && params.role ? params.role : "scout";
	const task = typeof params.task === "string" ? params.task : "";
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;
	const sourceSession = normalizeSession(params.sourceSession);
	const config = loadSubagentConfig({ agentDir });
	const roleProfiles = loadRoleProfiles({ agentDir, cwd });
	const roleProfile = roleProfiles[roleName];
	const scope = makeScope(cwd);
	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: roleProfile?.workspaceStrategy ?? "read-only", cwd };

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
	const parentModelRef = normalizeModelRef(params.parentModel ?? params.model);

	const makeBlockedRuntime = ({ reason, evidence, nextActions, validator, extraCard, inputExtra }) => {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model: extraCard?.model ?? parentModelRef,
			...(extraCard ?? {}),
			workspace: baseWorkspace,
			validation: {
				validator: validator ?? "scheduling-policy-v1",
				passed: false,
				evidence: [reason, ...(evidence ?? [])].filter(Boolean),
			},
			limitations: ["Task Run was blocked before Executor start"],
			nextActions: nextActions ?? ["Inspect the blocked reason and start a new Task Run"],
			reason,
			sourceSession,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: { ...params, cwd, ...timeoutFields, effectiveConfig, roleProfile, ...(inputExtra ?? {}) },
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	};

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

	const depthResult = resolveTaskDepth(params, scope);
	if (depthResult.error) {
		return makeBlockedRuntime({ reason: depthResult.error });
	}
	const delegationDepth = depthResult.depth;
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
	const selectedModel = modelResolution.model;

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
			model: selectedModel,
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
				effectiveConfig,
				roleProfile,
				delegationDepth,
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

	const toolPolicy = applyRoleToolPolicy(
		selection.provider,
		selection.providerView,
		roleProfile,
		delegationDepth,
		allowedMaxDepth,
	);
	const provider = toolPolicy.provider;
	const providerView = toolPolicy.providerView;
	const evidence = [
		...modelResolution.evidence,
		`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
		`Delegation depth ${delegationDepth} within allowed maximum ${allowedMaxDepth}`,
		...(toolPolicy.evidence ? [toolPolicy.evidence] : []),
	];
	const card = makeCard({
		taskId,
		runId,
		status: "queued",
		role: roleName,
		model: selectedModel,
		provider: provider.id,
		providerDescriptor: providerView,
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
		workspace: baseWorkspace,
		validation: {
			validator: "capability-provider-preflight-v1",
			passed: false,
			evidence,
		},
		nextActions: ["Use status or await to observe this Task Run"],
		sourceSession,
	});
	const input = {
		...params,
		cwd,
		...timeoutFields,
		effectiveConfig,
		roleProfile,
		delegationDepth,
		model: selectedModel,
		parentModel: parentModelRef,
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
	const record = {
		version: 1,
		scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
		input,
		card,
		audit: [],
	};
	const runtime = registerRuntime(scope, taskId, record);
	auditAction(runtime, action, sourceSession);
	enqueueRun(runtime, input, task);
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
		status: "queued",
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
	enqueueRun(runtime, resumeInput, RESUME_PROMPT);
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
	const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : process.cwd();
	const result = listRegistry({
		agentDir,
		cwd,
		roleName: typeof params.role === "string" ? params.role : undefined,
		bundle: typeof params.bundle === "string" ? params.bundle : undefined,
		capability: params.capability,
		capabilities: params.capabilities,
	});
	const config = loadSubagentConfig({ agentDir });
	return { ...result, config: publicConfigView(config) };
}

async function handleRequest(request) {
	if (["run", "start", "status", "await", "list", "resume"].includes(request.method)) {
		scheduleQueued();
	}
	switch (request.method) {
		case "ping":
			return { protocol: PROTOCOL_VERSION, pid: process.pid, agentDir };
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
