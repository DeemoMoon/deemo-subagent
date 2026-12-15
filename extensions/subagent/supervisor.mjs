/**
 * Local Subagent Supervisor for one Pi agent directory.
 *
 * Spawned on demand by the extension, listens on an OS-local Unix socket, and
 * executes each Task Run with a real Pi RPC child process and persistent Pi
 * session. Plain ESM so it can be launched by any supported Node runtime
 * without needing Pi's extension loader.
 */

import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";

const PROTOCOL_VERSION = 1;
const IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const RPC_START_TIMEOUT_MS = 15_000;
const RPC_RUN_TIMEOUT_MS = 90_000;
const SHUTDOWN_GRACE_MS = 5_000;

const READ_ONLY_BUNDLE = Object.freeze({
	name: "code-read",
	sideEffect: "read",
	tools: Object.freeze(["read", "grep", "find", "ls"]),
});

const BUILTIN_ROLES = Object.freeze({
	scout: Object.freeze({
		name: "scout",
		bundle: "code-read",
		systemPrompt:
			"You are the scout Role Profile in a Pi-native Delegated Task. " +
			"You may use only the explicit read-only tools provided in this capability bundle. " +
			"Inspect the requested material and report concise findings. Do not claim actions you did not take.",
	}),
});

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
fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
try {
	fs.chmodSync(stateDir, 0o700);
} catch {
	/* best effort */
}

let idleTimer;
function touchIdle() {
	if (idleTimer) clearTimeout(idleTimer);
	idleTimer = setTimeout(() => shutdown(), IDLE_TIMEOUT_MS);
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

function makeCard({ taskId, runId, status, role, model, workspace, output, validation, limitations, nextActions, reason }) {
	const timestamp = nowIso();
	return {
		taskId,
		runId,
		status,
		role,
		...(model ? { model } : {}),
		workspace,
		result: {
			output: output ?? "",
			references: workspace.sessionFile ? [workspace.sessionFile] : [],
		},
		validation: validation ?? { validator: "minimal-read-only-v1", passed: false, evidence: [] },
		limitations: limitations ?? [],
		nextActions: nextActions ?? [],
		...(reason ? { reason } : {}),
		createdAt: timestamp,
		updatedAt: timestamp,
	};
}

function writeTaskRecord(taskId, card, input) {
	const dir = path.join(stateDir, "tasks", taskId);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, "task.json");
	fs.writeFileSync(file, JSON.stringify({ input, card }, null, 2), { encoding: "utf-8", mode: 0o600 });
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		/* best effort */
	}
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

async function executeRpcRun({ agentDir: runAgentDir, cwd, task, model, thinkingLevel, roleProfile, bundle, runDir, runId }) {
	const promptPath = path.join(runDir, "role-prompt.md");
	fs.writeFileSync(promptPath, roleProfile.systemPrompt, { encoding: "utf-8", mode: 0o600 });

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
		"--tools",
		bundle.tools.join(","),
		"--no-extensions",
		"--no-skills",
		"--no-mcp",
		"--no-context-files",
		"--no-prompt-templates",
		"--no-themes",
		"--offline",
		"--append-system-prompt",
		promptPath,
	];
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

async function handleRun(params) {
	const roleName = typeof params.role === "string" && params.role ? params.role : "scout";
	const task = typeof params.task === "string" ? params.task : "";
	const cwd = typeof params.cwd === "string" ? params.cwd : process.cwd();
	const model = params.model;
	const thinkingLevel = typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined;

	const taskId = `task-${crypto.randomUUID()}`;
	const runId = `run-${crypto.randomUUID()}`;
	const baseWorkspace = { strategy: "read-only", cwd };

	if (!task.trim()) {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			workspace: baseWorkspace,
			reason: "Task input is empty",
			nextActions: ["Provide a non-empty task description"],
		});
		writeTaskRecord(taskId, card, params);
		return card;
	}

	const roleProfile = BUILTIN_ROLES[roleName];
	if (!roleProfile) {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			workspace: baseWorkspace,
			reason: `Unknown Role Profile: ${roleName}. Available: ${Object.keys(BUILTIN_ROLES).join(", ")}`,
			nextActions: ["Choose an available read-only Role Profile"],
		});
		writeTaskRecord(taskId, card, params);
		return card;
	}

	if (!model || typeof model.provider !== "string" || typeof model.id !== "string") {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			workspace: baseWorkspace,
			reason: "No model selected for the Delegated Task",
			nextActions: ["Select an available model in the parent Pi session"],
		});
		writeTaskRecord(taskId, card, params);
		return card;
	}

	if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
		const card = makeCard({
			taskId,
			runId,
			status: "blocked",
			role: roleName,
			model,
			workspace: baseWorkspace,
			reason: `Task workspace does not exist: ${cwd}`,
			nextActions: ["Run the task from an existing workspace directory"],
		});
		writeTaskRecord(taskId, card, params);
		return card;
	}

	const runDir = path.join(stateDir, "tasks", taskId, "run");
	fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(runDir, 0o700);
	} catch {
		/* best effort */
	}

	const bundle = READ_ONLY_BUNDLE;
	const execution = await executeRpcRun({
		agentDir,
		cwd,
		task,
		model,
		thinkingLevel,
		roleProfile,
		bundle,
		runDir,
		runId,
	});

	const sessionFile = execution.sessionFile;
	const workspace = { ...baseWorkspace, ...(sessionFile ? { sessionFile } : {}) };
	const evidence = [];
	const limitations = [];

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

	const card = makeCard({
		taskId,
		runId,
		status,
		role: roleName,
		model: execution.actualModel,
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
	});
	writeTaskRecord(taskId, card, params);
	return card;
}

async function handleRequest(request) {
	switch (request.method) {
		case "ping":
			return { protocol: PROTOCOL_VERSION, pid: process.pid, agentDir };
		case "run":
			return await handleRun(request.params ?? {});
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
