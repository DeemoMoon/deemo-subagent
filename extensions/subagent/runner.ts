import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Api, Model } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CHILD_ERROR_LIMIT, createChildEvents, type ChildEventOptions, type ChildResult, type Outcome } from "./child-events.ts";

export type { ChildActivity, Outcome, UsageSummary } from "./child-events.ts";

type Request = ChildEventOptions & {
	cwd: string;
	toolBinDir: string;
	model: Model<Api>;
	auth: { apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string; env?: Record<string, string> };
	thinkingLevel?: string;
	instruction: string;
	task: string;
};

const MAX_STDOUT_BYTES = 32 * 1024 * 1024;

function prepareAgentDir(dir: string, { model, auth, toolBinDir }: Request): NodeJS.ProcessEnv {
	// Use the parent's resolved request credentials, not its auth store or a copy
	// of an OAuth refresh token. Keep credential values out of argv and files.
	const env: NodeJS.ProcessEnv = { ...auth.env, PI_SUBAGENT_CHILD_KEY: auth.apiKey };
	const headers = Object.fromEntries(Object.entries({ ...model.headers, ...auth.headers }).map(([name, value], i) => {
		if (value === null) return [name, null];
		const key = `PI_SUBAGENT_CHILD_HEADER_${i}`;
		env[key] = value;
		return [name, `$${key}`];
	}));
	const { id, name, reasoning, thinkingLevelMap, input, inputLimits, cost, promptCache,
		contextWindow, maxTokens, samplingParams, samplingParamsByThinkingLevel, compat } = model;
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [model.provider]: {
		api: model.api,
		baseUrl: auth.baseUrl ?? model.baseUrl,
		...(auth.apiKey ? { apiKey: "$PI_SUBAGENT_CHILD_KEY" } : {}),
		headers,
		models: [{ id, name, reasoning, thinkingLevelMap, input, inputLimits, cost, promptCache,
			contextWindow, maxTokens, samplingParams, samplingParamsByThinkingLevel, compat }],
	} } }), { mode: 0o600 });
	const childBin = join(dir, "bin");
	mkdirSync(childBin, { mode: 0o700 });
	for (const name of ["rg", "fd"]) {
		const source = join(toolBinDir, name);
		const info = lstatSync(source, { throwIfNoEntry: false });
		if (!info?.isFile() || (info.mode & 0o111) === 0) {
			throw new Error(`Pi-managed ${name} binary is missing from ${toolBinDir}; install it with Pi before using search tools.`);
		}
		symlinkSync(realpathSync(source), join(childBin, name));
		env[`PI_SUBAGENT_${name.toUpperCase()}_PATH`] = join(childBin, name);
	}
	return env;
}

function invocation(args: string[]): [string, string[]] {
	const entry = process.argv[1];
	if (entry && /[\\/]pi-coding-agent[\\/]dist[\\/]cli\.js$/.test(entry) && existsSync(entry)) {
		return [process.execPath, [entry, ...args]];
	}
	if (/^(node|bun)(\.exe)?$/i.test(basename(process.execPath))) {
		for (const dir of (process.env.PATH ?? "").split(delimiter)) {
			const candidate = join(dir, process.platform === "win32" ? "pi.exe" : "pi");
			try { accessSync(candidate, constants.X_OK); return [candidate, args]; } catch { /* check the next PATH entry */ }
		}
		throw new Error("Cannot locate the parent Pi executable.");
	}
	return [process.execPath, args];
}

export async function runPi(request: Request): Promise<ChildResult> {
	if (request.signal?.aborted) return { outcome: { status: "cancelled", reason: "Cancelled before starting Pi." } };
	const dir = mkdtempSync(join(tmpdir(), "pi-subagent-"));
	try {
		const credentials = prepareAgentDir(dir, request);
		const [command, args] = invocation([
			"--mode", "json", "-p", "--no-session", "--agent-dir", dir,
			"--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
			"--no-approve", "--offline", "--no-builtin-tools",
			"--extension", fileURLToPath(new URL("./child-tools.ts", import.meta.url)),
			"--provider", request.model.provider, "--model", request.model.id,
			...(request.thinkingLevel ? ["--thinking", request.thinkingLevel] : []),
			"--append-system-prompt", request.instruction,
			"--", `Task:\n${request.task}`,
		]);
		const env: NodeJS.ProcessEnv = {
			...credentials,
			HOME: process.env.HOME,
			TMPDIR: process.env.TMPDIR,
			PATH: [...new Set([dirname(process.execPath), "/usr/bin", "/bin", "/usr/local/bin"])].join(delimiter),
			PI_CODING_AGENT_DIR: dir,
			PI_SUBAGENT_CHILD_ROOT: request.cwd,
			PI_SUBAGENT_CHILD_WRITABLE: request.writable ? "1" : "0",
		};
		return await collect(command, args, dir, env, request);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function collect(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, request: Request): Promise<ChildResult> {
	const { signal } = request;
	return new Promise((resolve) => {
		const events = createChildEvents(request);
		const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
		// Node's stdio overloads do not specialize stdout/stderr with an extra fd.
		const stdout = child.stdout!;
		const stderrStream = child.stderr!;
		let stderr = "";
		let bytes = 0;
		let stopOutcome: Outcome | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let spawnError: Error | undefined;

		const signalGroup = (kind: NodeJS.Signals) => {
			// The group can outlive its leader; wait for pipe close, not the leader's exit.
			if (!child.pid) return;
			try { process.kill(-child.pid, kind); } catch { /* process group no longer exists */ }
		};
		const terminate = (status: Outcome["status"], reason: string) => {
			if (stopOutcome) return;
			stopOutcome = { status, reason };
			signalGroup("SIGTERM");
			killTimer = setTimeout(() => {
				signalGroup("SIGKILL");
				// An inherited pipe must not keep the slot occupied beyond the cleanup grace period.
				for (const pipe of child.stdio) pipe?.destroy();
			}, 1_000);
		};
		const cancel = () => terminate("cancelled", "Cancelled by the parent Pi session.");

		stdout.setEncoding("utf8");
		stdout.on("data", (chunk: string) => {
			bytes += Buffer.byteLength(chunk);
			if (bytes > MAX_STDOUT_BYTES) {
				events.discardPending();
				terminate("failed", "Child Pi exceeded the output limit.");
			} else {
				events.push(chunk);
			}
		});
		stderrStream.setEncoding("utf8");
		stderrStream.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-CHILD_ERROR_LIMIT); });
		child.on("error", (error) => { spawnError = error; });
		child.on("close", (code) => {
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener("abort", cancel);
			resolve(events.finish({ code, stderr, spawnError: spawnError?.message, stopOutcome }));
		});
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
	});
}
