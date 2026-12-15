import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createConnection, type Socket } from "node:net";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createLineAssembler } from "./line.ts";

const SUPERVISOR_DIR_NAME = "subagent-supervisor";
const SOCKET_FILE_NAME = "supervisor.sock";
const CONNECT_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 120_000;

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

async function ensureSupervisor(agentDir: string): Promise<Socket> {
	const paths = supervisorPaths(agentDir);

	try {
		return await connectSocket(paths.socketPath);
	} catch {
		/* not running yet or stale socket */
	}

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

function sendOnSocket(socket: Socket, request: unknown): Promise<any> {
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
			socket.destroy();
			if (record.ok) resolve(record.result);
			else reject(new Error(record.error?.message ?? "Supervisor request failed"));
		});

		const timer = setTimeout(() => {
			cleanup();
			socket.destroy();
			reject(new Error("Supervisor request timed out"));
		}, REQUEST_TIMEOUT_MS);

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

export async function callSupervisor(
	agentDir: string,
	method: string,
	params: Record<string, unknown>,
): Promise<any> {
	const socket = await ensureSupervisor(agentDir);
	const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
	return sendOnSocket(socket, { id, method, params });
}
