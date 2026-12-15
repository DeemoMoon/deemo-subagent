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
 * await timeouts.
 */

import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { BUILTIN_ROLES, collectRequestedCapabilities, listRegistry, resolveProviderSelection } from "./capabilities.mjs";

const PROTOCOL_VERSION = 1;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;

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

function registerRuntime(scope, taskId, record) {
	const dir = taskDir(scope, taskId);
	const runtime = { taskId, scope, dir, record, waiters: new Set() };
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
	const runtime = { taskId, scope, dir, record, waiters: new Set() };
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

function waitForExit(proc, timeoutMs) {
	return new Promise((resolve) => {
		if (proc.exitCode !== null || proc.signalCode !== null) {
			resolve({ code: proc.exitCode, signal: proc.signalCode });
			return;
		}
		const timer = setTimeout(() => {
			proc.removeListener("close", onClose);
			resolve(null);
		}, timeoutMs);
		const onClose = (code, signal) => {
			clearTimeout(timer);
			resolve({ code, signal });
		};
		proc.once("close", onClose);
	});
}

async function stopRpcChild(proc) {
	if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
	try {
		proc.stdin.end();
	} catch {
		/* ignore */
	}
	try {
		proc.kill("SIGTERM");
	} catch {
		/* ignore */
	}
	const exited = await waitForExit(proc, SHUTDOWN_GRACE_MS);
	if (exited) return;
	try {
		proc.kill("SIGKILL");
	} catch {
		/* ignore */
	}
	await waitForExit(proc, 2_000);
}

async function executeRpcRun({ agentDir: runAgentDir, cwd, task, model, thinkingLevel, roleProfile, provider, runDir, runId }) {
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
		stdio: ["pipe", "pipe", "pipe"],
		env: childEnv,
	});

	let stderr = "";
	proc.stderr?.on("data", (chunk) => {
		stderr += chunk.toString();
		if (stderr.length > 32_000) stderr = stderr.slice(-32_000);
	});

	let nextCommandId = 1;
	const pendingResponses = new Map();
	const eventWaiters = new Set();
	let spawnError;
	let closed = false;
	let actualModel = { provider: model.provider, id: model.id };
	let lastAssistantError;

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
		if (record?.type === "message_end" && record.message?.role === "assistant") {
			if (record.message.stopReason === "error" || record.message.errorMessage) {
				lastAssistantError = record.message.errorMessage || "Assistant turn failed";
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
	proc.on("close", () => {
		closed = true;
		const tail = stdoutAssembler.pending();
		if (tail.trim()) stdoutAssembler.push("\n");
		for (const { reject, timer } of pendingResponses.values()) {
			clearTimeout(timer);
			reject(new Error(closed ? "Pi RPC child exited before responding" : "Pi RPC child closed"));
		}
		pendingResponses.clear();
		emitEvent({ type: "process_close" });
	});

	const sendCommand = (type, payload = {}) =>
		new Promise((resolve, reject) => {
			if (spawnError) {
				reject(spawnError);
				return;
			}
			const id = `cmd-${nextCommandId++}`;
			const timer = setTimeout(() => {
				pendingResponses.delete(id);
				reject(new Error(`RPC command timed out: ${type}`));
			}, RPC_START_TIMEOUT_MS);
			pendingResponses.set(id, { resolve, reject, timer });
			proc.stdin.write(`${JSON.stringify({ id, type, ...payload })}\n`);
		});

	const waitForEvent = (predicate, timeoutMs) => {
		let cancel;
		const promise = new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				eventWaiters.delete(waiter);
				reject(new Error(`Timed out waiting for Pi RPC event`));
			}, timeoutMs);
			const waiter = (event) => {
				if (predicate(event)) {
					clearTimeout(timer);
					eventWaiters.delete(waiter);
					resolve(event);
				}
			};
			cancel = () => {
				clearTimeout(timer);
				eventWaiters.delete(waiter);
				resolve(undefined);
			};
			eventWaiters.add(waiter);
		});
		promise.cancel = cancel;
		return promise;
	};

	let sessionFile;
	let finalText = "";
	let failureReason;
	try {
		const state = await sendCommand("get_state");
		if (state?.sessionFile) sessionFile = state.sessionFile;
		if (state?.model?.provider && state?.model?.id) {
			actualModel = { provider: state.model.provider, id: state.model.id };
		}

		const settledPromise = waitForEvent((event) => event?.type === "agent_settled", RPC_RUN_TIMEOUT_MS);
		const promptResponse = await sendCommand("prompt", { message: task });
		const disposition = promptResponse?.disposition;
		if (disposition === "handled") {
			settledPromise.catch(() => {});
			settledPromise.cancel?.();
			failureReason = "Prompt was handled without starting an agent run";
		} else {
			const settled = await settledPromise;
			if (settled?.aborted) failureReason = "Pi RPC run was aborted";
		}

		const last = await sendCommand("get_last_assistant_text");
		finalText = typeof last?.text === "string" ? last.text : "";
		if (!failureReason && !finalText && lastAssistantError) failureReason = lastAssistantError;
	} catch (error) {
		failureReason = error instanceof Error ? error.message : String(error);
	} finally {
		await stopRpcChild(proc);
	}

	if (!sessionFile) {
		// Fall back to looking up the persisted session file in the run directory.
		const files = fs.existsSync(runDir) ? fs.readdirSync(runDir).filter((name) => name.endsWith(".jsonl")) : [];
		if (files.length > 0) sessionFile = path.join(runDir, files[files.length - 1]);
	}

	return {
		status: failureReason ? "failed" : "completed",
		failureReason,
		actualModel,
		sessionFile,
		finalText,
		stderr: stderr.trim(),
	};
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
	const roleProfile = BUILTIN_ROLES[roleName];

	const scope = makeScope(cwd);
	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: roleProfile?.workspaceStrategy ?? "read-only", cwd };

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
			input: { ...params, cwd },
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
	const record = {
		version: 1,
		scope: { agentDir: scope.agentDir, workspaceIdentity: scope.workspaceIdentity },
		input: {
			...params,
			cwd,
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
		},
		card,
		audit: [],
	};
	const runtime = registerRuntime(scope, taskId, record);
	auditAction(runtime, action, sourceSession);

	activeTaskIds.add(taskId);
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	setImmediate(() => {
		void runTask(runtime, {
			role: roleName,
			task,
			cwd,
			model,
			thinkingLevel,
			runId,
			provider,
			selection,
		});
	});
	return runtime;
}

async function runTask(runtime, params) {
	const { taskId, runId } = runtime.record.card;
	const runDir = path.join(runtime.dir, "run");
	fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(runDir, 0o700);
	} catch {
		/* best effort */
	}

	let execution;
	try {
		const roleProfile = BUILTIN_ROLES[params.role];
		const provider = params.provider ?? runtime.record.input?.selection?.provider;
		execution = await executeRpcRun({
			agentDir,
			cwd: params.cwd,
			task: params.task,
			model: params.model,
			thinkingLevel: params.thinkingLevel,
			roleProfile,
			provider,
			runDir,
			runId,
		});
	} catch (error) {
		execution = {
			status: "failed",
			failureReason: error instanceof Error ? error.message : String(error),
			actualModel: params.model,
			sessionFile: undefined,
			finalText: "",
			stderr: "",
		};
	}

	try {
		const existing = runtime.record.card;
		const sessionFile = execution.sessionFile;
		const workspace = { ...(existing.workspace ?? { cwd: params.cwd, strategy: "read-only" }) };
		if (sessionFile) workspace.sessionFile = sessionFile;
		const evidence = [];
		const limitations = [];

		if (existing.provider) {
			evidence.push(`Selected Provider fixed for this Task Run: ${existing.provider}`);
		}
		evidence.push(
			execution.failureReason
				? `Pi RPC child did not complete cleanly: ${execution.failureReason}`
				: "Pi RPC child completed after agent_settled",
		);
		if (sessionFile && fs.existsSync(sessionFile)) {
			const size = fs.statSync(sessionFile).size;
			evidence.push(`Persistent Pi session saved: ${sessionFile} (${size} bytes)`);
			if (size <= 0) {
				limitations.push("Persistent Pi session file is empty");
			}
		} else {
			limitations.push("Persistent Pi session file was not found");
		}
		if (execution.finalText.trim()) {
			evidence.push(`Assistant response captured (${execution.finalText.trim().length} chars)`);
		} else {
			limitations.push("Assistant response was empty");
		}
		if (execution.stderr && execution.status !== "completed") {
			limitations.push(`Pi RPC stderr: ${execution.stderr}`);
		}

		const validationPassed =
			execution.status === "completed" &&
			Boolean(execution.finalText.trim()) &&
			Boolean(sessionFile && fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0);

		let status = execution.status;
		let reason = execution.failureReason;
		if (status === "completed" && !validationPassed) {
			status = "blocked";
			reason = `Result Validator rejected the Task Run: ${limitations.join("; ") || "missing evidence"}`;
		}

		runtime.record.card = makeCard({
			taskId,
			runId,
			status,
			role: existing.role,
			model: execution.actualModel,
			provider: existing.provider,
			providerDescriptor: existing.providerDescriptor,
			providerSelection: existing.providerSelection,
			bundle: existing.bundle,
			capabilities: existing.capabilities,
			workspace,
			output: execution.finalText,
			validation: {
				validator: "minimal-read-only-v1",
				passed: validationPassed,
				evidence,
			},
			limitations,
			nextActions:
				status === "completed"
					? []
					: [status === "blocked" ? "Resolve the blocked reason before retrying" : "Inspect the run evidence; retry creates a new Task Run"],
			reason,
			sourceSession: existing.sourceSession,
			createdAt: existing.createdAt,
		});
		persistRecord(runtime);
	} catch (error) {
		const existing = runtime.record.card;
		const reason = error instanceof Error ? error.message : String(error);
		runtime.record.card = makeCard({
			taskId,
			runId,
			status: "failed",
			role: existing.role,
			model: params.model,
			provider: existing.provider,
			providerDescriptor: existing.providerDescriptor,
			providerSelection: existing.providerSelection,
			bundle: existing.bundle,
			capabilities: existing.capabilities,
			workspace: existing.workspace ?? { strategy: "read-only", cwd: params.cwd },
			validation: { validator: "minimal-read-only-v1", passed: false, evidence: [`Supervisor failed to record Task Run: ${reason}`] },
			limitations: ["Task Run state could not be finalized"],
			nextActions: ["Inspect the Supervisor failure and start a new Task Run"],
			reason,
			sourceSession: existing.sourceSession,
			createdAt: existing.createdAt,
		});
		persistRecord(runtime);
	} finally {
		activeTaskIds.delete(taskId);
		notifyWaiters(runtime);
		touchIdle();
	}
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
