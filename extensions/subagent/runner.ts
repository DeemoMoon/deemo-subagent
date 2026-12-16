import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

export type UsageSummary = Usage & { cacheHitRate?: number };
export type Outcome = {
	status: "completed" | "failed" | "cancelled" | "timed-out";
	output?: string;
	reason?: string;
	usage?: UsageSummary;
};

const READ_TOOLS = ["read", "grep", "find", "ls"] as const;
const WRITE_TOOLS = ["edit", "write"] as const;
type Activity = { tool: typeof READ_TOOLS[number] | typeof WRITE_TOOLS[number]; target?: string };
export type ChildActivity = { current?: Activity; recent?: Activity & { status: "completed" | "failed" }; usage?: UsageSummary };

type Request = {
	cwd: string;
	toolBinDir: string;
	model: Model<Api>;
	auth: { apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string; env?: Record<string, string> };
	thinkingLevel?: string;
	instruction: string;
	task: string;
	writable: boolean;
	signal?: AbortSignal;
	onActivity?: (activity: ChildActivity) => void;
};

const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const MAX_RESULT_CHARS = 50_000;
const ERROR_LIMIT = 2_000;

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

// The only child argument shown in progress is a filtered path hint.
// It does not tell consumers whether the child validated or used that path.
function displayTarget(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim() || value.length > 160) return;
	if (/^[~@/]|[:\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
	if (value.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")) return;
	return value;
}

export async function runPi(request: Request): Promise<Outcome> {
	if (request.signal?.aborted) return { status: "cancelled", reason: "Cancelled before starting Pi." };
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

function addUsage(total: Usage | undefined, next: Usage): Usage {
	if (!total) return { ...next, cost: { ...next.cost } };
	return {
		input: total.input + next.input,
		output: total.output + next.output,
		cacheRead: total.cacheRead + next.cacheRead,
		cacheWrite: total.cacheWrite + next.cacheWrite,
		...(total.cacheWrite1h !== undefined || next.cacheWrite1h !== undefined ? { cacheWrite1h: (total.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) } : {}),
		...(total.reasoning !== undefined || next.reasoning !== undefined ? { reasoning: (total.reasoning ?? 0) + (next.reasoning ?? 0) } : {}),
		...(total.imageOutput !== undefined || next.imageOutput !== undefined ? { imageOutput: (total.imageOutput ?? 0) + (next.imageOutput ?? 0) } : {}),
		totalTokens: total.totalTokens + next.totalTokens,
		cost: {
			input: total.cost.input + next.cost.input,
			output: total.cost.output + next.cost.output,
			cacheRead: total.cost.cacheRead + next.cost.cacheRead,
			cacheWrite: total.cost.cacheWrite + next.cost.cacheWrite,
			total: total.cost.total + next.cost.total,
			...(total.cost.totalFromProvider !== undefined || next.cost.totalFromProvider !== undefined
				? { totalFromProvider: total.cost.totalFromProvider === true && next.cost.totalFromProvider === true }
				: {}),
		},
	};
}

function summarizeUsage(usage: Usage): UsageSummary {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return { ...usage, ...(prompt > 0 ? { cacheHitRate: usage.cacheRead / prompt } : {}) };
}

function hasUsage(usage: Usage | undefined): usage is Usage {
	return !!usage && (usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.totalTokens > 0);
}

function createUsageTracker() {
	let completedUsage: Usage | undefined;
	let currentUsage: Usage | undefined;
	let sawUsage = false;
	return {
		resetCurrent() {
			currentUsage = undefined;
		},
		applyUpdate(value: unknown): boolean {
			if (!hasUsage(value as Usage | undefined)) return false;
			currentUsage = value as Usage;
			sawUsage = true;
			return true;
		},
		complete(value: unknown): boolean {
			currentUsage = undefined;
			if (!hasUsage(value as Usage | undefined)) return false;
			completedUsage = addUsage(completedUsage, value as Usage);
			sawUsage = true;
			return true;
		},
		total(): UsageSummary | undefined {
			let total = completedUsage;
			if (currentUsage) total = addUsage(total, currentUsage);
			return sawUsage && total ? summarizeUsage(total) : undefined;
		},
	};
}

function collect(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, { signal, onActivity, writable }: Pick<Request, "signal" | "onActivity" | "writable">): Promise<Outcome> {
	return new Promise((resolve) => {
		const allowedTools = new Set<string>([...READ_TOOLS, ...(writable ? WRITE_TOOLS : [])]);
		const activeTools = new Map<string, Activity>();
		let recent: ChildActivity["recent"];
		const usageTracker = createUsageTracker();
		let lastActivity = "";
		const totalUsage = () => usageTracker.total();
		const publishActivity = () => {
			const current = [...activeTools.values()].at(-1);
			const usage = totalUsage();
			const activity: ChildActivity = { ...(current ? { current } : {}), ...(recent ? { recent } : {}), ...(usage ? { usage } : {}) };
			const key = JSON.stringify(activity);
			if (key === lastActivity) return;
			lastActivity = key;
			onActivity?.(activity);
		};
		const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe", "pipe"] });
		// Node's stdio overloads do not specialize stdout/stderr with an extra fd.
		const stdout = child.stdout!;
		const stderrStream = child.stderr!;
		const lines = createInterface({ input: stdout });
		let stderr = "";
		let lastAssistant: { text: string; stopReason?: string; errorMessage?: string } | undefined;
		let finished = false;
		let bytes = 0;
		let stop: Outcome | undefined;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		let spawnError: Error | undefined;
		let exited = false;

		const configured = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
		const timeoutMs = Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : DEFAULT_TIMEOUT_MS;
		const kill = (kind: NodeJS.Signals) => {
			if (!child.pid || exited) return;
			try { process.kill(-child.pid, kind); } catch { /* already exited */ }
		};
		const terminate = (status: Outcome["status"], reason: string) => {
			if (stop) return;
			stop = { status, reason };
			kill("SIGTERM");
			killTimer = setTimeout(() => kill("SIGKILL"), 1_000);
		};
		const cancel = () => terminate("cancelled", "Cancelled by the parent Pi session.");
		const timer = setTimeout(() => terminate("timed-out", `Child Pi exceeded ${timeoutMs} ms.`), timeoutMs);

		stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > MAX_STDOUT_BYTES) terminate("failed", "Child Pi exceeded the output limit.");
		});
		stderrStream.setEncoding("utf8");
		stderrStream.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-ERROR_LIMIT); });
		lines.on("line", (line) => {
			if (stop) return;
			let event;
			try { event = JSON.parse(line); } catch { return; }
			if (onActivity && typeof event?.toolCallId === "string") {
				const id = event.toolCallId;
				if (event.type === "tool_execution_start" && allowedTools.has(event.toolName)) {
					const target = displayTarget(event.args?.path);
					activeTools.set(id, { tool: event.toolName, ...(target ? { target } : {}) });
					publishActivity();
				} else if (event.type === "tool_execution_end") {
					const ended = activeTools.get(id);
					if (ended) {
						activeTools.delete(id);
						recent = { ...ended, status: event.isError ? "failed" : "completed" };
						publishActivity();
					}
				}
			}
			if (event?.type === "message_start" && event.message?.role === "assistant") usageTracker.resetCurrent();
			if (event?.type === "message_update" && usageTracker.applyUpdate(event.usage)) publishActivity();
			if (event?.type === "agent_end") finished = true;
			if (event?.type !== "message_end" || event.message?.role !== "assistant") return;
			const { content, stopReason, errorMessage, usage } = event.message;
			if (usage && usageTracker.complete(usage)) publishActivity();
			const text = (Array.isArray(content) ? content : [])
				.filter((part) => part?.type === "text" && typeof part.text === "string")
				.map((part) => part.text).join("\n").trim().slice(0, MAX_RESULT_CHARS);
			lastAssistant = { text, stopReason, errorMessage };
		});
		child.on("error", (error) => { spawnError = error; });
		child.on("exit", () => { exited = true; });
		child.on("close", (code) => {
			clearTimeout(timer);
			if (killTimer) clearTimeout(killTimer);
			signal?.removeEventListener("abort", cancel);
			lines.close();
			const usage = totalUsage();
			const withUsage = (outcome: Outcome): Outcome => usage ? { ...outcome, usage } : outcome;
			if (stop) return resolve(withUsage(stop));
			const output = lastAssistant?.text || undefined;
			const complete = finished && code === 0 && lastAssistant?.stopReason === "stop" && output;
			if (complete) return resolve(withUsage({ status: "completed", output }));
			const reason = spawnError?.message || lastAssistant?.errorMessage || stderr.trim() ||
				(lastAssistant?.stopReason ? `Child Pi stopped with ${lastAssistant.stopReason}.` : `Child Pi exited without a completed answer (${code ?? "signal"}).`);
			resolve(withUsage({ status: "failed", output, reason: reason.slice(0, ERROR_LIMIT) }));
		});
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
	});
}
