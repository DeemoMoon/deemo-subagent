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

import { spawn, spawnSync } from "node:child_process";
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
	const referenceList = uniqueRefs([
		workspace.sessionFile,
		...(Array.isArray(references) ? references : []),
		...artifactList.map((item) => item.ref),
		...commitList.map((item) => item.ref),
	]);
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
		artifacts: artifactList,
		commits: commitList,
		references: referenceList,
		dependencies: dependencyList,
		result: {
			output: output ?? "",
			references: referenceList,
			artifacts: cloneJson(artifactList),
			commits: cloneJson(commitList),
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
		dependencyWatchers: [],
		dependencyCheckScheduled: false,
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
			artifacts: cloneJson(card.result?.artifacts ?? card.artifacts ?? []) ?? [],
			commits: cloneJson(card.result?.commits ?? card.commits ?? []) ?? [],
		},
		artifacts: cloneJson(card.artifacts ?? card.result?.artifacts ?? []) ?? [],
		commits: cloneJson(card.commits ?? card.result?.commits ?? []) ?? [],
		references: [...(card.references ?? card.result?.references ?? [])],
		dependencies: cloneJson(card.dependencies ?? []) ?? [],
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
	if (!["completed", "complete-with-limitations"].includes(card.status)) return false;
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
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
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
	notifyWaiters(runtime);
	return cardView(runtime);
}

function finalizeNormal(runtime, exec, input, outcome) {
	const existing = runtime.record.card;
	const workspace = cardWorkspace(runtime, input, exec);
	const sessionFile = workspace.sessionFile;
	const finalText = outcome.finalText ?? "";
	const failureReason = outcome.failureReason;
	const evidence = [];
	const limitations = [];
	const dependencies = existing.dependencies ?? [];
	if (dependencies.length > 0) {
		evidence.push(`Upstream dependencies satisfied: ${dependencies.map((item) => item.taskId).join(", ")}`);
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

	const detectedRefs = detectResultReferences({
		cwd: input.cwd,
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
		dependencies,
		artifacts,
		commits,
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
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
		dependencies: existing.dependencies ?? [],
		artifacts: existing.artifacts ?? existing.result?.artifacts ?? [],
		commits: existing.commits ?? existing.result?.commits ?? [],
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
		workspace,
		output: partial,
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
	const snapshot =
		roleProfile.workspaceStrategy && roleProfile.workspaceStrategy !== "read-only"
			? {
					files: captureWorkspaceSnapshot(input.cwd),
					gitHead: captureGitHead(input.cwd),
				}
			: undefined;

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
				snapshot,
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
		return finalizeNormal(runtime, exec, input, { finalText, failureReason, snapshot });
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
		status: "running",
		role: existing.role,
		model: existing.model ?? input.model,
		provider: existing.provider,
		providerDescriptor: existing.providerDescriptor,
		providerSelection: existing.providerSelection,
		bundle: existing.bundle,
		capabilities: existing.capabilities,
		workspace: { ...(existing.workspace ?? {}) },
		output: existing.result?.output ?? "",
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
	const releaseInput = {
		...input,
		dependencySpecs: specs,
		explicitReferences,
		dependencyTaskIds: specs.map((spec) => spec.taskId),
	};
	startRunLoop(runtime, releaseInput, buildTaskPrompt(input.task ?? "", dependencyViews, referenceCheck.references));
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
	const normalizedDependencies = normalizeTaskDependencies(params);
	const dependencySpecs = normalizedDependencies.specs;
	const explicitReferences = normalizedDependencies.references;
	const dependencyTaskIds = dependencySpecs.map((spec) => spec.taskId);
	const dependencyFields = { dependencySpecs, explicitReferences, dependencyTaskIds };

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
			input: { ...params, cwd, ...timeoutFields, ...dependencyFields },
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	}

	const dependencyState = resolveTaskDependencies(scope, dependencySpecs);
	const dependencyFailures = dependencyFailureReasons(dependencyState);
	if (dependencyFailures.length > 0) {
		const reason = dependencyFailures.join("; ");
		const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			workspace: baseWorkspace,
			validation: {
				validator: "task-dependency-gate-v1",
				passed: false,
				evidence: [...new Set(dependencyFailures)],
			},
			limitations: ["Downstream Task Run was blocked before Executor start"],
			nextActions: ["Resolve or redo the upstream Task Run, then create a new downstream Task Run"],
			reason,
			sourceSession,
			dependencies,
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: { ...params, cwd, ...timeoutFields, ...dependencyFields },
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
			dependencies: dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card)),
		});
		const record = {
			version: 1,
			scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
			input: {
				...params,
				cwd,
				...timeoutFields,
				...dependencyFields,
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
	const selectionInput = {
		...params,
		cwd,
		...timeoutFields,
		...dependencyFields,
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

	if (dependencyState.pending.length > 0) {
		const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
		const card = makeCard({
			taskId,
			runId,
			status: "queued",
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
					`Task Run queued waiting for upstream dependencies: ${dependencyState.pending.map((item) => item.taskId).join(", ")}`,
					`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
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
			card,
			audit: [],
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
			card,
			audit: [],
		};
		const runtime = registerRuntime(scope, taskId, record);
		auditAction(runtime, action, sourceSession);
		return runtime;
	}

	const dependencies = dependencyState.resolved.map((upstream) => dependencyCardView(upstream.record.card));
	const preflightEvidence = [
		"Task Run started in background",
		`Provider ${provider.id} selected (${selection.autoSelected ? "single candidate auto-selected" : "explicit selection"}); Capability Probe passed`,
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
			evidence: preflightEvidence,
		},
		nextActions: ["Use status or await to observe this Task Run"],
		sourceSession,
		dependencies,
	});
	const record = {
		version: 1,
		scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
		input: selectionInput,
		card,
		audit: [],
	};
	const runtime = registerRuntime(scope, taskId, record);
	auditAction(runtime, action, sourceSession);
	startRunLoop(runtime, selectionInput, buildTaskPrompt(task, dependencies, referenceCheck.references));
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
	if (TERMINAL_STATUSES.has(status)) {
		return cardView(runtime, { reason: `Cannot cancel ${status} Task Run; it is already terminal` });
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

async function handleRequest(request) {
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
