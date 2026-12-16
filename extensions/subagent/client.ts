import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createConnection, type Socket } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { currentIdentity } from "./identity.mjs";
import { createLineAssembler } from "./line.mjs";

const SUPERVISOR_DIR_NAME = "subagent-supervisor";
const SOCKET_FILE_NAME = "supervisor.sock";
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 120_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;

export interface SupervisorPaths {
	stateDir: string;
	socketPath: string;
}

export function supervisorPaths(agentDir: string): SupervisorPaths {
	const stateDir = path.join(agentDir, SUPERVISOR_DIR_NAME);
	return { stateDir, socketPath: path.join(stateDir, SOCKET_FILE_NAME) };
}

function isGenericRuntime(execName: string): boolean {
	return /^(node|bun)(\.exe)?$/.test(execName);
}

function supervisorRuntime(): string {
	const execName = path.basename(process.execPath).toLowerCase();
	if (isGenericRuntime(execName)) return process.execPath;
	// When Pi itself is a packaged executable, a plain Node runtime is needed
	// to run the supervisor module.
	return process.env.PI_SUBAGENT_NODE_BIN || "node";
}

function supervisorEnv(agentDir: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_CODING_AGENT_DIR: agentDir,
	};
	const currentScript = process.argv[1];
	if (currentScript && fs.existsSync(currentScript) && currentScript.includes("pi-coding-agent")) {
		env.PI_SUBAGENT_PI_ENTRY = currentScript;
	}
	if (isGenericRuntime(path.basename(process.execPath).toLowerCase())) {
		env.PI_SUBAGENT_NODE_BIN = process.execPath;
	}
	return env;
}

function spawnSupervisor(agentDir: string, paths: SupervisorPaths): void {
	fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(paths.stateDir, 0o700);
	} catch {
		/* best effort */
	}

	const supervisorEntry = fileURLToPath(new URL("./supervisor.mjs", import.meta.url));
	const child = spawn(supervisorRuntime(), [supervisorEntry, "--agent-dir", agentDir], {
		detached: true,
		stdio: "ignore",
		env: supervisorEnv(agentDir),
	});
	child.unref();
}

function connectSocket(socketPath: string): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		const onError = (error: Error) => {
			socket.removeListener("connect", onConnect);
			reject(error);
		};
		const onConnect = () => {
			socket.removeListener("error", onError);
			socket.setEncoding("utf8");
			resolve(socket);
		};
		socket.once("error", onError);
		socket.once("connect", onConnect);
	});
}

async function spawnAndWait(agentDir: string, paths: SupervisorPaths): Promise<Socket> {
	fs.mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
	try {
		fs.rmSync(paths.socketPath, { force: true });
	} catch {
		/* ignore */
	}

	spawnSupervisor(agentDir, paths);

	const deadline = Date.now() + CONNECT_TIMEOUT_MS;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			return await connectSocket(paths.socketPath);
		} catch (error) {
			lastError = error;
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
	}
	throw new Error(`Subagent Supervisor did not become ready: ${String(lastError)}`);
}

async function ensureSupervisor(agentDir: string): Promise<Socket> {
	const paths = supervisorPaths(agentDir);

	try {
		return await connectSocket(paths.socketPath);
	} catch {
		/* not running yet or stale socket */
	}

	return spawnAndWait(agentDir, paths);
}

function sendRequestOnSocket(socket: Socket, request: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
	return new Promise((resolve, reject) => {
		const assembler = createLineAssembler((line) => {
			if (!line.trim()) return;
			let record: any;
			try {
				record = JSON.parse(line);
			} catch (error) {
				cleanup();
				socket.destroy();
				reject(new Error(`Invalid Supervisor response: ${String(error)}`));
				return;
			}
			if (record?.type !== "response" || record.id !== (request as any).id) return;
			cleanup();
			if (record.ok) resolve(record.result);
			else {
				const error = new Error(record.error?.message ?? "Supervisor request failed") as Error & { code?: string };
				if (record.error?.code) error.code = record.error.code;
				reject(error);
			}
		});

		const timer = setTimeout(() => {
			cleanup();
			socket.destroy();
			reject(new Error("Supervisor request timed out"));
		}, timeoutMs);

		const cleanup = () => {
			clearTimeout(timer);
			socket.removeListener("data", onData);
			socket.removeListener("close", onClose);
			socket.removeListener("error", onError);
		};
		const onData = (chunk: string | Buffer) => assembler.push(chunk.toString());
		const onClose = () => {
			cleanup();
			reject(new Error("Supervisor closed the connection before responding"));
		};
		const onError = (error: Error) => {
			cleanup();
			reject(error);
		};

		socket.on("data", onData);
		socket.on("close", onClose);
		socket.on("error", onError);
		socket.write(`${JSON.stringify(request)}\n`);
	});
}

async function handshake(socket: Socket, identity: { protocol: number; buildId: string }): Promise<any> {
	return sendRequestOnSocket(
		socket,
		{
			id: `handshake-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
			method: "handshake",
			params: { ...identity, clientPid: process.pid },
		},
		HANDSHAKE_TIMEOUT_MS,
	);
}

function processAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!processAlive(pid)) return true;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	return !processAlive(pid);
}

async function replaceOldSupervisor(
	agentDir: string,
	socket: Socket,
	old: any,
	paths: SupervisorPaths,
): Promise<void> {
	// No active Task Runs: ask the old Supervisor to exit, then spawn the
	// current build. Never touch an old Supervisor with active work.
	try {
		await sendRequestOnSocket(
			socket,
			{
				id: `shutdown-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
				method: "shutdown",
				params: { upgrade: true, reason: "protocol_or_build_mismatch" },
				protocol: old?.protocol,
				buildId: old?.buildId,
			},
			3_000,
		);
	} catch {
		/* fall back to process termination input below after confirming no active tasks */
	}
	try {
		socket.destroy();
	} catch {
		/* ignore */
	}

	const pid = Number(old?.pid);
	if (Number.isInteger(pid) && pid > 1 && pid !== process.pid && processAlive(pid)) {
		const exited = await waitForProcessExit(pid, 1_500);
		if (!exited) {
			try {
				process.kill(pid, "SIGTERM");
			} catch {
				/* already gone */
			}
			await waitForProcessExit(pid, 1_500);
		}
	}
	try {
		fs.rmSync(paths.socketPath, { force: true });
	} catch {
		/* ignore */
	}
}

function isTransientHandshakeError(error: unknown): boolean {
	const code = (error as { code?: string } | undefined)?.code;
	const message = error instanceof Error ? error.message : String(error);
	return (
		code === "ECONNRESET" ||
		code === "ECONNREFUSED" ||
		code === "EPIPE" ||
		/closed the connection before responding/i.test(message)
	);
}

export async function callSupervisor(
	agentDir: string,
	method: string,
	params: Record<string, unknown>,
): Promise<any> {
	const identity = currentIdentity();
	const paths = supervisorPaths(agentDir);

	for (let attempt = 0; attempt < 4; attempt++) {
		const socket = await ensureSupervisor(agentDir);
		let remote: any;
		try {
			remote = await handshake(socket, identity);
		} catch (error) {
			socket.destroy();
			if (attempt < 3 && isTransientHandshakeError(error)) {
				await new Promise((resolve) => setTimeout(resolve, 60));
				continue;
			}
			throw error;
		}
		const compatible =
			remote &&
			Number(remote.protocol) === Number(identity.protocol) &&
			remote.buildId === identity.buildId &&
			path.resolve(String(remote.agentDir ?? "")) === path.resolve(agentDir);

		if (!compatible) {
			socket.destroy();
			const activeTasks = Array.isArray(remote?.activeTasks) ? remote.activeTasks : [];
			if (activeTasks.length > 0) {
				const activeSummary = activeTasks
					.map((task: any) =>
						typeof task === "string" ? task : `${task.taskId}/${task.runId} (${task.status})`,
					)
					.join(", ");
				const message =
					`Supervisor protocol/build mismatch: running Supervisor has protocol ${remote?.protocol} build ${remote?.buildId}, ` +
					`client has protocol ${identity.protocol} build ${identity.buildId}. ` +
					`Active Task Runs are still running (${activeSummary}); the old Supervisor was not terminated and no new Task Run was submitted to it.`;
				const error = new Error(message) as Error & { code?: string; activeTasks?: unknown[]; supervisorPid?: number };
				error.code = "protocol_mismatch_active_tasks";
				error.activeTasks = activeTasks;
				error.supervisorPid = remote?.pid;
				throw error;
			}

			await replaceOldSupervisor(agentDir, socket, remote, paths);
			continue;
		}

		const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
		try {
			const result = await sendRequestOnSocket(socket, {
				id,
				method,
				params,
				protocol: identity.protocol,
				buildId: identity.buildId,
				clientPid: process.pid,
			});
			socket.destroy();
			return result;
		} catch (error) {
			socket.destroy();
			throw error;
		}
	}
	throw new Error("Subagent Supervisor could not complete a compatible protocol/build handshake");
}
