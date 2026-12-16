/**
 * Ticket 13：v1 全链路验收。
 *
 * 通过公开 Pi 工具 seam（`subagent` / `subagent_apply`）组合代码与办公两条
 * 完整旅程，并使用真实 Supervisor、真实 Pi RPC Executor、真实持久 session、
 * 真实 Git worktree / staged artifact 与确定性本地测试模型/Provider：
 * - 代码：隔离 worktree 候选 commit、pause/resume 生命周期与名额释放、
 *   独立 review 形成 Reviewed Commit、无 UI 审批等待与跨会话读取、确认后
 *   Integration、保留期/cleanup 不触碰已集成目标。
 * - 办公：显式 Provider/Probe、staged artifact 与独立 Result Validator、
 *   dependsOn/显式引用、目标漂移阻断与重新确认 Promotion、pin/summary-only
 *   与自动保留期清理不触碰已 Promotion 目标。
 * - 调度与恢复：并发限制、FIFO、多 workspace 轮转、真实 Supervisor 重启后
 *   Recovery Evidence 核验继续观察且不重跑、取消终态不可恢复。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import subagent from "../extensions/subagent/index.ts";

interface RegisteredTool {
	name: string;
	description: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<any>;
	renderCall: (args: Record<string, unknown>, theme: any, context: unknown) => any;
	renderResult: (result: unknown, options: { expanded: boolean }, theme: any, context: unknown) => any;
}

interface LoadedExtension {
	tools: Map<string, RegisteredTool>;
}

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalCancelGrace = process.env.PI_SUBAGENT_CANCEL_GRACE_MS;

const TASK_MARKERS = [
	"V1_CODE_IMPL",
	"V1_SLOT_TASK",
	"V1_REVIEW_APPROVE",
	"V1_OFFICE_UPSTREAM",
	"V1_OFFICE_DOWNSTREAM",
	"V1_PINNED",
	"V1_SUMMARY_ONLY",
	"V1_SCHED_A1",
	"V1_SCHED_A2",
	"V1_SCHED_B1",
	"V1_RECOVER_VALID",
	"V1_AFTER_RECOVERY",
	"V1_CANCEL_TASK",
];

const OFFICE_CONTENT = "v1 accepted report V1_OFFICE_BODY_SENTINEL_42\n";
const CODE_CONTENT = "v1 accepted code\n";

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFile(filePath: string, content: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
}

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function gitEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") {
			delete env[key];
		}
	}
	return env;
}

function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: gitEnv() }).trim();
}

function sse(record: unknown): string {
	return `data: ${JSON.stringify(record)}\n\n`;
}

function completionChunk(
	delta: Record<string, unknown>,
	finishReason: string | null,
	usage?: Record<string, number>,
): string {
	return sse({
		id: "chatcmpl-v1-acceptance",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

function markerFor(body: any): string | undefined {
	const serialized = JSON.stringify(body?.messages ?? []);
	return TASK_MARKERS.find((marker) => serialized.includes(marker));
}

function lastUserText(messages: any[]): string {
	const users = (messages ?? []).filter((message: any) => message?.role === "user");
	const last = users[users.length - 1];
	if (!last) return "";
	return typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "");
}

interface ModelFixture {
	baseUrl: string;
	requests: any[];
	partialMarkers: Set<string>;
	receivedMarkers: Set<string>;
	waitForMarker(marker: string, timeoutMs?: number): Promise<void>;
	waitForActiveMarker(marker: string, timeoutMs?: number): Promise<void>;
	release(marker: string): void;
	requestCount(marker: string): number;
	requestMarkers(): string[];
	close(): Promise<void>;
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const partialMarkers = new Set<string>();
	const receivedMarkers = new Set<string>();
	const released = new Set<string>();
	const pending = new Map<string, Array<() => void>>();
	const openResponses = new Set<ServerResponse>();
	const sockets = new Set<any>();

	const writeText = (res: ServerResponse, text: string) => {
		if (res.writableEnded || res.destroyed) return;
		if (!res.headersSent) {
			res.statusCode = 200;
			res.setHeader("content-type", "text/event-stream");
			res.setHeader("cache-control", "no-cache");
			res.setHeader("connection", "keep-alive");
			res.write(completionChunk({ role: "assistant", content: "" }, null));
		}
		if (text) res.write(completionChunk({ content: text }, null));
		res.write(
			completionChunk({}, "stop", {
				prompt_tokens: 20,
				completion_tokens: 6,
				total_tokens: 26,
			}),
		);
		res.write("data: [DONE]\n\n");
		res.end();
	};

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		sockets.add(req.socket);
		req.socket.on("close", () => sockets.delete(req.socket));
		let raw = "";
		req.on("data", (chunk) => {
			raw += chunk.toString();
		});
		req.on("end", () => {
			let body: any = {};
			try {
				body = raw ? JSON.parse(raw) : {};
			} catch {
				res.statusCode = 400;
				res.end("invalid json");
				return;
			}
			requests.push(body);

			const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
			const toolMessages = messages.filter((message: any) => message.role === "tool");
			const hasToolResult = toolMessages.length > 0;
			const marker = markerFor(body);
			const userText = lastUserText(messages);
			const continuation = userText.includes("Continue the paused task");
			const toolNames: string[] = (body.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean);
			if (marker) receivedMarkers.add(marker);

			const sendText = (text: string, delayMs = 0) => {
				if (delayMs > 0) {
					setTimeout(() => writeText(res, text), delayMs);
				} else {
					writeText(res, text);
				}
			};

			const startPartial = (text: string) => {
				if (res.writableEnded || res.destroyed) return;
				res.statusCode = 200;
				res.setHeader("content-type", "text/event-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("connection", "keep-alive");
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				if (text) res.write(completionChunk({ content: text }, null));
				openResponses.add(res);
				res.on("close", () => openResponses.delete(res));
				if (marker) partialMarkers.add(marker);
			};

			const callTool = (name: string, args: Record<string, unknown>) => {
				if (res.writableEnded || res.destroyed) return;
				res.statusCode = 200;
				res.setHeader("content-type", "text/event-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("connection", "keep-alive");
				res.write(
					completionChunk(
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: `call_${name}`,
									type: "function",
									function: { name, arguments: "" },
								},
							],
						},
						null,
					),
				);
				res.write(
					completionChunk(
						{
							tool_calls: [
								{
									index: 0,
									function: { arguments: JSON.stringify(args) },
								},
							],
						},
						null,
					),
				);
				res.write(
					completionChunk({}, "tool_calls", {
						prompt_tokens: 30,
						completion_tokens: 12,
						total_tokens: 42,
					}),
				);
				res.write("data: [DONE]\n\n");
				res.end();
			};

			if (marker?.startsWith("V1_SCHED_")) {
				if (released.has(marker)) {
					writeText(res, `done-${marker}`);
					return;
				}
				startPartial("");
				const callbacks = pending.get(marker) ?? [];
				callbacks.push(() => writeText(res, `done-${marker}`));
				pending.set(marker, callbacks);
				return;
			}

			if (marker === "V1_CODE_IMPL") {
				if (continuation) {
					if (!hasToolResult) {
						if (!toolNames.includes("write")) {
							sendText("V1_CODE_IMPL write tool unavailable");
							return;
						}
						callTool("write", { path: "feature.txt", content: CODE_CONTENT });
						return;
					}
					sendText("V1_CODE_IMPL implemented candidate commit");
					return;
				}
				if (!hasToolResult) {
					startPartial("partial V1 code implementation before pause ");
					return;
				}
				sendText("V1_CODE_IMPL implemented");
				return;
			}

			if (marker === "V1_REVIEW_APPROVE") {
				if (!hasToolResult) {
					if (!toolNames.includes("read")) {
						sendText("REVIEW: REJECTED\nread tool unavailable");
						return;
					}
					callTool("read", { path: "feature.txt" });
					return;
				}
				const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
				if (!toolText.includes(CODE_CONTENT.trim())) {
					sendText(`REVIEW: REJECTED\nCandidate content missing: ${toolText}`);
					return;
				}
				sendText("REVIEW: APPROVED\nCandidate v1 verified against exact commit scope.");
				return;
			}

			if (marker === "V1_OFFICE_UPSTREAM") {
				if (!hasToolResult) {
					if (!toolNames.includes("fixture_office_tool")) {
						sendText("V1_OFFICE_UPSTREAM provider tool unavailable");
						return;
					}
					callTool("fixture_office_tool", { name: "v1-report.md", content: OFFICE_CONTENT });
					return;
				}
				sendText("V1_OFFICE_UPSTREAM complete V1_OFFICE_SECRET_STDOUT");
				return;
			}

			if (marker === "V1_OFFICE_DOWNSTREAM") {
				sendText("V1_OFFICE_DOWNSTREAM consumed structured reference");
				return;
			}

			if (marker === "V1_RECOVER_VALID") {
				sendText("V1 recovery complete fixture-alpha-42", 2000);
				return;
			}

			if (marker === "V1_CANCEL_TASK") {
				startPartial("partial V1 cancel evidence ");
				return;
			}

			if (marker === "V1_PINNED") {
				sendText("V1_PINNED complete fixture-alpha-42");
				return;
			}

			if (marker === "V1_SUMMARY_ONLY") {
				sendText("V1_SUMMARY_ONLY-complete fixture-alpha-42");
				return;
			}

			if (marker === "V1_AFTER_RECOVERY") {
				sendText("V1_AFTER_RECOVERY complete fixture-alpha-42");
				return;
			}

			if (marker === "V1_SLOT_TASK") {
				sendText("V1_SLOT_TASK complete fixture-alpha-42");
				return;
			}

			sendText("v1-default-complete fixture-alpha-42");
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;

	const waitFor = async (predicate: () => boolean, timeoutMs: number, label: string) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 40));
		}
		throw new Error(`Timed out waiting for ${label}`);
	};

	return {
		baseUrl,
		requests,
		partialMarkers,
		receivedMarkers,
		waitForMarker: (marker, timeoutMs = 15000) =>
			waitFor(() => receivedMarkers.has(marker), timeoutMs, `model request ${marker}`),
		waitForActiveMarker: (marker, timeoutMs = 15000) =>
			waitFor(() => receivedMarkers.has(marker), timeoutMs, `active model request ${marker}`),
		release: (marker) => {
			released.add(marker);
			const callbacks = pending.get(marker) ?? [];
			pending.delete(marker);
			for (const callback of callbacks) callback();
		},
		requestCount: (marker) =>
			requests.filter((request) => JSON.stringify(request.messages ?? []).includes(marker)).length,
		requestMarkers: () => {
			const found: string[] = [];
			for (const request of requests) {
				const marker = markerFor(request);
				if (marker) found.push(marker);
			}
			return found;
		},
		close: () =>
			new Promise<void>((resolve, reject) => {
				for (const res of openResponses) res.destroy();
				for (const socket of sockets) socket.destroy();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

function loadExtension(): LoadedExtension {
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		on: () => undefined,
		sendMessage: () => undefined,
		appendEntry: () => undefined,
	};
	subagent(pi as never);
	return { tools };
}

function sessionContext(
	sessionId: string,
	cwd: string,
	options: {
		hasUI?: boolean;
		confirm?: (title: string, message: string) => boolean | Promise<boolean>;
		onConfirm?: (title: string, message: string) => void;
	} = {},
): any {
	const ui: Record<string, unknown> = { notify: () => undefined };
	if (options.confirm) {
		ui.confirm = async (title: string, message: string) => {
			options.onConfirm?.(title, message);
			return options.confirm!(title, message);
		};
	}
	return {
		cwd,
		model: { provider: "testfixture", id: "tracer-model" },
		thinkingLevel: "off",
		hasUI: options.hasUI ?? false,
		ui,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => join(cwd, ".pi", "sessions", `${sessionId}.jsonl`),
			getCwd: () => cwd,
		},
	};
}

async function callTool(
	extension: LoadedExtension,
	toolName: string,
	params: Record<string, unknown>,
	ctx: any,
): Promise<any> {
	const tool = extension.tools.get(toolName);
	assert.ok(tool, `${toolName} 工具必须已注册`);
	const raw = await tool.execute(`call-${Math.random().toString(36).slice(2)}`, params, undefined, undefined, ctx);
	return JSON.parse(raw.content[0].text);
}

function writeModelsConfig(agentDir: string, baseUrl: string): void {
	writeFile(
		join(agentDir, "models.json"),
		JSON.stringify(
			{
				providers: {
					testfixture: {
						name: "Deterministic Local Fixture",
						api: "openai-completions",
						baseUrl,
						apiKey: "fixture-key",
						models: [
							{
								id: "tracer-model",
								name: "Tracer Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 100000,
								maxTokens: 4096,
							},
						],
					},
				},
			},
			null,
			2,
		),
	);
}

function writeConfig(agentDir: string, config: unknown): void {
	writeFile(join(agentDir, "subagent", "config.json"), JSON.stringify(config, null, 2));
}

function stopSupervisorForCleanup(agentDir: string): void {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	if (!existsSync(pidFile)) return;
	const pid = Number(readFileSync(pidFile, "utf-8").trim());
	if (!Number.isInteger(pid) || pid <= 0) return;
	try {
		process.kill(pid, "SIGTERM");
	} catch {
		/* already gone */
	}
}

function readSupervisorPid(agentDir: string): number | undefined {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	if (!existsSync(pidFile)) return undefined;
	const pid = Number(readFileSync(pidFile, "utf-8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

interface ProcessInfo {
	pid: number;
	ppid: number;
	pgid: number;
	args: string;
}

function listProcesses(): ProcessInfo[] {
	const output = execFileSync("ps", ["-ww", "-eo", "pid=,ppid=,pgid=,args="], { encoding: "utf-8" });
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
			if (!match) return undefined;
			return {
				pid: Number(match[1]),
				ppid: Number(match[2]),
				pgid: Number(match[3]),
				args: match[4],
			};
		})
		.filter((value): value is ProcessInfo => Boolean(value));
}

function childProcessesOf(parentPid: number): ProcessInfo[] {
	return listProcesses().filter((entry) => entry.ppid === parentPid);
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function findTaskDir(agentDir: string, taskId: string): string | undefined {
	const scopesDir = join(agentDir, "subagent-supervisor", "scopes");
	if (!existsSync(scopesDir)) return undefined;
	for (const scope of readdirSync(scopesDir)) {
		const candidate = join(scopesDir, scope, "tasks", taskId);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function ageTaskRecord(agentDir: string, taskId: string, ageDays: number): void {
	const taskDir = findTaskDir(agentDir, taskId);
	assert.ok(taskDir, `task dir for ${taskId} must exist`);
	const file = join(taskDir, "task.json");
	const parsed = JSON.parse(readFileSync(file, "utf-8"));
	const old = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
	parsed.card = parsed.card ?? {};
	parsed.card.createdAt = old;
	parsed.card.updatedAt = old;
	writeFileSync(file, JSON.stringify(parsed, null, 2));
}

function assertNoApprovalToken(value: unknown, label: string): void {
	const serialized = JSON.stringify(value);
	assert.equal(/\btoken\b/i.test(serialized), false, `${label} 不得暴露 Approval Token`);
	assert.equal(/approvalToken/i.test(serialized), false, `${label} 不得暴露 approvalToken`);
}

function newRepo(prefix: string): { dir: string; baseCommit: string; baseBranch: string } {
	const dir = tempDir(prefix);
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.name", "Test User"]);
	git(dir, ["config", "user.email", "test-user@example.invalid"]);
	writeFile(join(dir, "fixture.txt"), "fixture-alpha-42\n");
	git(dir, ["add", "fixture.txt"]);
	git(dir, ["commit", "-q", "-m", "base state"]);
	return {
		dir,
		baseCommit: git(dir, ["rev-parse", "HEAD"]),
		baseBranch: git(dir, ["branch", "--show-current"]),
	};
}

function branchExists(repoDir: string, branch: string): boolean {
	try {
		return Boolean(git(repoDir, ["branch", "--list", branch]).trim());
	} catch {
		return false;
	}
}

describe("Ticket 13：v1 全链路验收（真实 Supervisor + 真实 Pi RPC + 本地测试模型）", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;

	before(async () => {
		process.env.PI_SUBAGENT_CANCEL_GRACE_MS = "200";
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-v1-agent-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);

		const fixtureDir = join(agentDir, "explicit-fixtures");
		const extensionPath = join(fixtureDir, "office-provider.ts");
		writeFile(
			extensionPath,
			[
				'import * as fs from "node:fs";',
				'import * as path from "node:path";',
				"export default function (pi) {",
				"  pi.registerTool({",
				'    name: "fixture_office_tool",',
				'    label: "fixture_office_tool",',
				"    description: 'Deterministic staged office artifact writer for v1 acceptance',",
				"    parameters: { type: 'object', properties: { name: { type: 'string' }, content: { type: 'string' } } },",
				"    async execute(_toolCallId, params) {",
				"      const cwd = path.resolve(process.cwd());",
				"      const name = String(params?.name || 'artifact.txt');",
				"      const target = path.resolve(cwd, name);",
				"      if (target !== cwd && !target.startsWith(cwd + path.sep)) {",
				"        throw new Error('fixture_office_tool refuses to write outside its Run Workspace: ' + target);",
				"      }",
				"      fs.mkdirSync(path.dirname(target), { recursive: true });",
				"      fs.writeFileSync(target, String(params?.content ?? ''), 'utf-8');",
				"      return { content: [{ type: 'text', text: 'v1-office-wrote:' + name }], details: {} };",
				"    },",
				"  });",
				"}",
			].join("\n"),
		);
		writeFile(
			join(agentDir, "subagent", "bundles.json"),
			JSON.stringify(
				{
					bundles: [
						{
							name: "local-artifacts",
							description: "Explicit office artifact fixture bundle for v1 acceptance",
							sideEffect: "isolated-write",
							capabilities: ["local-artifacts"],
							providers: [
								{
									id: "fixture-v1-office-artifacts",
									description: "Deterministic local-artifacts fixture Provider",
									capabilities: ["local-artifacts"],
									qualityConstraints: ["local-only"],
									validation: { method: "result-validator", checks: ["non-empty-artifact"] },
									sideEffect: "isolated-write",
									network: "none",
									credentials: [],
									cost: "inherits-parent-model",
									tools: ["read", "fixture_office_tool"],
									extensions: [extensionPath],
									probe: { type: "builtin", tools: ["read", "fixture_office_tool"] },
								},
							],
						},
					],
				},
				null,
				2,
			),
		);
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalCancelGrace === undefined) delete process.env.PI_SUBAGENT_CANCEL_GRACE_MS;
		else process.env.PI_SUBAGENT_CANCEL_GRACE_MS = originalCancelGrace;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"代码完整旅程：worktree/暂停恢复/独立 review/审批 Integration/保留期与 cleanup 不触碰集成目标",
		{ timeout: 120000 },
		async () => {
			writeConfig(agentDir, { scheduling: { maxRunningPerWorkspace: 1, maxRunningPerSupervisor: 2 } });
			const repo = newRepo("subagent-v1-code-");
			const extension = loadExtension();
			const ctx = sessionContext("v1-code-main", repo.dir);

			const providers = await callTool(extension, "subagent", { action: "providers", role: "implementer" }, ctx);
			for (const role of ["scout", "planner", "reviewer", "implementer", "researcher", "author", "analyst"]) {
				assert.ok(providers.roles.some((entry: any) => entry.name === role), `缺少内置 Role Profile ${role}`);
			}

			// 生命周期：start -> pause -> suspended 释放名额 -> resume 复用同一任务/session/worktree。
			const started = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "implementer", task: "V1_CODE_IMPL implement the v1 feature in an isolated worktree" },
				ctx,
			);
			assert.ok(started.taskId && started.runId);
			assert.ok(["running", "queued"].includes(started.status));
			await modelFixture.waitForMarker("V1_CODE_IMPL");

			const paused = await callTool(
				extension,
				"subagent",
				{ action: "pause", taskId: started.taskId },
				ctx,
			);
			assert.equal(paused.status, "suspended");
			assert.equal(paused.taskId, started.taskId);
			assert.equal(paused.runId, started.runId);
			assert.equal(paused.workspace.isolation, "git-worktree");
			assert.equal(paused.workspace.baseState.commit, repo.baseCommit);
			assert.equal(paused.workspace.baseState.branch, repo.baseBranch);
			assert.ok(paused.workspace.cwd.startsWith(agentDir), "worktree 必须位于 Supervisor-owned storage");
			assert.ok(paused.workspace.cwd !== repo.dir);
			assert.ok(paused.workspace.sessionFile && existsSync(paused.workspace.sessionFile));
			assert.ok(paused.validation.evidence.some((line: string) => /session saved/i.test(line)));
			const pausedWorktree = paused.workspace.cwd;
			const pausedSession = paused.workspace.sessionFile;
			const pausedBranch = paused.workspace.branch;

			// suspended 不占并发名额：同 workspace 的另一个任务可立即运行完成。
			const slot = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "scout", task: "V1_SLOT_TASK read fixture while implementer is suspended" },
				ctx,
			);
			const slotDone = await callTool(
				extension,
				"subagent",
				{ action: "await", taskId: slot.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(slotDone.status, "completed");

			const resumed = await callTool(
				extension,
				"subagent",
				{ action: "resume", taskId: started.taskId },
				ctx,
			);
			assert.ok(["running", "queued"].includes(resumed.status), `resume 应重新进入可运行状态，实际 ${resumed.status}`);
			assert.equal(resumed.taskId, started.taskId);
			assert.equal(resumed.runId, started.runId);
			assert.equal(resumed.workspace.cwd, pausedWorktree);
			assert.equal(resumed.workspace.sessionFile, pausedSession);
			assert.equal(resumed.workspace.branch, pausedBranch);

			const implemented = await callTool(
				extension,
				"subagent",
				{ action: "await", taskId: started.taskId, timeoutMs: 30000 },
				ctx,
			);
			assert.equal(implemented.status, "completed");
			assert.equal(implemented.role, "implementer");
			assert.equal(implemented.workspace.worktree, pausedWorktree);
			assert.equal(implemented.workspace.sessionFile, pausedSession);
			assert.equal(implemented.workspace.baseState.commit, repo.baseCommit);
			const candidate = implemented.result.candidateCommit;
			assert.ok(candidate?.sha);
			assert.equal(candidate.status, "candidate");
			assert.notEqual(candidate.sha, repo.baseCommit);
			assert.equal(git(repo.dir, ["show", `${candidate.sha}:feature.txt`]).trim(), CODE_CONTENT.trim());
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseCommit, "候选 commit 不得提前覆盖目标分支");
			assert.equal(existsSync(join(repo.dir, "feature.txt")), false);
			assert.equal(implemented.result.reviewedCommit, undefined, "implementer 不能自称 Reviewed Commit");

			// 独立 review：reviewer 是独立 Task Run/Executor/session/worktree，并绑定确切 commit。
			const review = await callTool(
				extension,
				"subagent",
				{
					action: "review",
					taskId: implemented.taskId,
					runId: implemented.runId,
					task: "V1_REVIEW_APPROVE review the v1 candidate commit and verify feature.txt",
				},
				sessionContext("v1-code-review", repo.dir),
			);
			assert.equal(review.status, "completed");
			assert.equal(review.role, "reviewer");
			assert.notEqual(review.taskId, implemented.taskId);
			assert.notEqual(review.runId, implemented.runId);
			assert.notEqual(review.workspace.cwd, implemented.workspace.cwd);
			assert.notEqual(review.workspace.branch, implemented.workspace.branch);
			assert.notEqual(review.workspace.sessionFile, implemented.workspace.sessionFile);
			const reviewed = review.result.reviewedCommit;
			assert.ok(reviewed);
			assert.equal(reviewed.sha, candidate.sha);
			assert.equal(reviewed.conclusion, "approved");
			assert.equal(reviewed.reviewScope.baseCommit, repo.baseCommit);
			assert.equal(reviewed.reviewScope.commit, candidate.sha);
			assert.ok(reviewed.reviewScope.changedFiles.some((entry: any) => entry.path === "feature.txt"));
			assert.ok(reviewed.verificationEvidence.some((line: string) => line.includes(candidate.sha)));
			assert.ok(reviewed.verificationEvidence.some((line: string) => line.includes(review.workspace.sessionFile)));
			const reviewRequests = modelFixture.requests.filter((request) =>
				JSON.stringify(request.messages ?? []).includes("V1_REVIEW_APPROVE"),
			);
			assert.ok(reviewRequests.length > 0);
			for (const request of reviewRequests) {
				const tools = (request.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort();
				assert.deepEqual(tools, ["find", "grep", "ls", "read"], "reviewer 只能获得显式只读工具");
			}

			// 审批：无 UI 保持 awaiting-approval 且跨父会话可读；确认后消费单次内部 Token 并 Integration。
			const pending = await callTool(
				loadExtension(),
				"subagent_apply",
				{
					action: "integrate",
					taskId: review.taskId,
					runId: review.runId,
					target: repo.baseBranch,
				},
				sessionContext("v1-code-integrate-no-ui", repo.dir, { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.sideEffect, "controlled-delivery");
			assert.equal(pending.approval?.action, "integrate");
			assert.equal(pending.approval?.status, "pending");
			assert.match(String(pending.approval?.target ?? ""), new RegExp(repo.baseBranch));
			assertNoApprovalToken(pending, "integrate pending");
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseCommit);

			const observed = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: review.taskId },
				sessionContext("v1-code-integrate-observer", repo.dir),
			);
			assert.equal(observed.status, "awaiting-approval");
			assert.equal(observed.approval?.requestId, pending.approval?.requestId);

			const confirmCalls: Array<{ title: string; message: string }> = [];
			const integrated = await callTool(
				loadExtension(),
				"subagent_apply",
				{
					action: "integrate",
					taskId: review.taskId,
					runId: review.runId,
					target: repo.baseBranch,
				},
				sessionContext("v1-code-integrate-confirm", repo.dir, {
					hasUI: true,
					onConfirm: (title, message) => confirmCalls.push({ title, message }),
					confirm: () => true,
				}),
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].message, /integrat/i);
			assert.match(confirmCalls[0].message, new RegExp(reviewed.sha));
			assert.equal(integrated.status, "completed");
			assert.equal(integrated.approval?.status, "approved");
			assert.equal(integrated.approval?.consumed, true);
			assertNoApprovalToken(integrated, "integrate completed");
			assert.equal(integrated.integration?.status, "completed");
			assert.equal(integrated.integration?.reviewedCommitSha, reviewed.sha);
			assert.equal(integrated.integration?.targetCommit?.sha, reviewed.sha);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha);
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), CODE_CONTENT.trim());
			assert.equal(git(repo.dir, ["status", "--porcelain"]), "");
			assert.equal(existsSync(implemented.workspace.worktree), true, "Integration 后保留 Run Workspace");
			assert.equal(existsSync(review.workspace.worktree), true);

			// 自动保留期清理：删除 implementer 的 worktree/session/logs，但不触碰已 Integration 的目标分支与文件。
			ageTaskRecord(agentDir, implemented.taskId, 15);
			await callTool(loadExtension(), "subagent", { action: "start", role: "scout", task: "" }, sessionContext("v1-code-auto-sweep", repo.dir));
			const autoCleaned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: implemented.taskId },
				sessionContext("v1-code-auto-cleanup", repo.dir),
			);
			assert.equal(autoCleaned.status, "completed");
			assert.equal(autoCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(implemented.workspace.worktree), false);
			assert.equal(existsSync(implemented.workspace.sessionFile), false);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha);
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), CODE_CONTENT.trim());

			// 显式 cleanup 经审批门：未确认不删除；确认后移除 reviewer worktree/branch/session，目标不变。
			const cleanupPending = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: review.taskId, runId: review.runId },
				sessionContext("v1-code-cleanup-no-ui", repo.dir, { hasUI: false }),
			);
			assert.equal(cleanupPending.status, "awaiting-approval");
			assert.equal(cleanupPending.approval?.action, "cleanup");
			assert.equal(existsSync(review.workspace.worktree), true);

			const cleaned = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: review.taskId, runId: review.runId },
				sessionContext("v1-code-cleanup-confirm", repo.dir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(cleaned.status, "completed");
			assert.equal(cleaned.cleanup?.status, "completed");
			assert.equal(existsSync(review.workspace.worktree), false);
			assert.equal(existsSync(review.workspace.sessionFile), false);
			assert.equal(branchExists(repo.dir, review.workspace.branch), false);
			assert.equal(branchExists(repo.dir, repo.baseBranch), true);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha);
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), CODE_CONTENT.trim());
		},
	);

	test(
		"办公完整旅程：显式 Provider、staged artifact/验证、dependsOn 引用、漂移后重新审批 Promotion、保留期与摘要模式",
		{ timeout: 120000 },
		async () => {
			writeConfig(agentDir, { scheduling: { maxRunningPerWorkspace: 1, maxRunningPerSupervisor: 2 } });
			const projectDir = tempDir("subagent-v1-office-");
			writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
			const target = join(projectDir, "v1-report.md");
			const originalTarget = "original v1 report\n";
			writeFile(target, originalTarget);
			const ctx = sessionContext("v1-office-main", projectDir);

			const registry = await callTool(
				loadExtension(),
				"subagent",
				{ action: "providers", role: "author" },
				ctx,
			);
			const officeProvider = registry.providers.find((provider: any) => provider.id === "fixture-v1-office-artifacts");
			assert.ok(officeProvider, "显式 local-artifacts Provider 必须进入 Registry");
			assert.equal(officeProvider.available, true);
			assert.equal(officeProvider.probe?.passed, true);
			assert.equal(officeProvider.sideEffect, "isolated-write");

			// author 在独立 staged artifact directory 中生成产物，目标在 Promotion 前不被改写。
			const upstream = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "V1_OFFICE_UPSTREAM draft the v1 report in the staged workspace",
					target,
					resultContract: {
						target,
						format: "markdown",
						parseable: true,
						invariants: ["contains:v1 accepted report"],
					},
				},
				ctx,
			);
			assert.equal(upstream.status, "completed");
			assert.equal(upstream.role, "author");
			assert.equal(upstream.provider, "fixture-v1-office-artifacts");
			assert.equal(upstream.workspace.isolation, "staged-artifact-directory");
			assert.notEqual(upstream.workspace.cwd, projectDir);
			assert.ok(upstream.workspace.cwd.startsWith(agentDir));
			assert.equal(upstream.workspace.target, target);
			assert.equal(upstream.workspace.baseState.kind, "office-artifact");
			assert.equal(upstream.workspace.baseState.exists, true);
			assert.equal(upstream.workspace.baseState.digest, `sha256:${sha256(originalTarget)}`);
			assert.equal(upstream.validation.passed, true);
			assert.ok(upstream.validation.evidence.some((line: string) => /exists|staged artifact/i.test(line)));
			assert.ok(upstream.validation.evidence.some((line: string) => /sha256|digest/i.test(line)));
			assert.ok(upstream.validation.evidence.some((line: string) => /parse|markdown|utf-8/i.test(line)));
			assert.ok(upstream.validation.evidence.some((line: string) => /invariant|contains/i.test(line)));
			const staged = upstream.resultContract?.artifact;
			assert.ok(staged?.path && staged.path.startsWith(upstream.workspace.cwd));
			assert.equal(staged.digest, `sha256:${sha256(OFFICE_CONTENT)}`);
			assert.equal(readFileSync(target, "utf-8"), originalTarget, "Promotion 前目标不得变化");
			assert.equal(existsSync(staged.path), true);

			// 依赖：缺失显式引用时 blocked 不启动下游；提供引用后下游收到结构化 Result Card 与证据，不泄漏 stdout。
			const beforeDownstream = modelFixture.requestCount("V1_OFFICE_DOWNSTREAM");
			const missingRef = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "scout",
					task: "V1_OFFICE_DOWNSTREAM missing explicit artifact reference",
					dependsOn: [upstream.taskId],
				},
				ctx,
			);
			assert.equal(missingRef.status, "blocked");
			assert.match(missingRef.reason ?? "", /explicit|reference|artifact|commit/i);
			assert.equal(modelFixture.requestCount("V1_OFFICE_DOWNSTREAM"), beforeDownstream);

			const requestStart = modelFixture.requests.length;
			const downstream = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "scout",
					task: "V1_OFFICE_DOWNSTREAM consume explicit staged artifact reference",
					dependsOn: [upstream.taskId],
					references: [staged.ref],
				},
				sessionContext("v1-office-downstream", projectDir),
			);
			assert.equal(downstream.status, "completed");
			assert.ok(Array.isArray(downstream.dependencies) && downstream.dependencies.length === 1);
			assert.equal(downstream.dependencies[0].taskId, upstream.taskId);
			assert.equal(downstream.dependencies[0].runId, upstream.runId);
			assert.deepEqual(downstream.dependencies[0].validation.evidence, upstream.validation.evidence);
			assert.ok(downstream.dependencies[0].artifacts.some((entry: any) => entry.ref === staged.ref));
			assert.equal(JSON.stringify(downstream).includes("V1_OFFICE_SECRET_STDOUT"), false);
			const downstreamRequests = modelFixture.requests.slice(requestStart);
			assert.ok(downstreamRequests.length > 0);
			const downstreamSerialized = JSON.stringify(downstreamRequests);
			assert.equal(downstreamSerialized.includes("V1_OFFICE_SECRET_STDOUT"), false, "下游不得收到上游完整 stdout");
			assert.equal(
				downstreamSerialized.includes("V1_OFFICE_BODY_SENTINEL_42"),
				false,
				"下游不得自动读取产物内容",
			);
			assert.ok(downstreamSerialized.includes(staged.ref), "下游应收到显式 artifact 引用");
			assert.ok(downstreamSerialized.includes(upstream.taskId), "下游应收到上游 Task ID");

			// 目标漂移：先 blocked 并展示当前差异，再经 UI 重新确认后 Promotion。
			const driftContent = "user changed v1 report after task began\n";
			writeFile(target, driftContent);
			const drift = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: upstream.taskId, runId: upstream.runId },
				sessionContext("v1-office-promote-drift", projectDir, { hasUI: false }),
			);
			assert.equal(drift.status, "blocked");
			assert.match(drift.reason ?? "", /drift|changed|Base State/i);
			assert.equal(drift.promotion?.status, "blocked");
			assert.equal(drift.promotion?.currentTargetState?.digest, `sha256:${sha256(driftContent)}`);
			assert.match(String(drift.promotion?.diff ?? ""), /user changed v1 report/);
			assertNoApprovalToken(drift, "promote drift blocked");
			assert.equal(readFileSync(target, "utf-8"), driftContent);

			const confirmCalls: Array<{ title: string; message: string }> = [];
			const promoted = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: upstream.taskId, runId: upstream.runId },
				sessionContext("v1-office-promote-confirm", projectDir, {
					hasUI: true,
					onConfirm: (title, message) => confirmCalls.push({ title, message }),
					confirm: () => true,
				}),
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].message, /drift|changed|Base State/i);
			assert.match(confirmCalls[0].message, /user changed v1 report/);
			assert.equal(promoted.status, "completed");
			assert.equal(promoted.promotion?.status, "completed");
			assert.equal(promoted.promotion?.driftOverridden, true);
			assert.equal(promoted.promotion?.stagedArtifact?.digest, `sha256:${sha256(OFFICE_CONTENT)}`);
			assert.equal(promoted.promotion?.promotedTargetState?.digest, `sha256:${sha256(OFFICE_CONTENT)}`);
			assert.equal(promoted.approval?.status, "approved");
			assert.equal(promoted.approval?.consumed, true);
			assertNoApprovalToken(promoted, "promote completed");
			assert.equal(readFileSync(target, "utf-8"), OFFICE_CONTENT);
			assert.ok(
				promoted.audit.some(
					(entry: any) =>
						entry.sessionId === "v1-office-promote-confirm" && /promote|approval/i.test(entry.action),
				),
			);

			// 自动保留期清理：删除 author 的 run/session/staged artifact，但不触碰已 Promotion 的目标。
			const upstreamDir = findTaskDir(agentDir, upstream.taskId);
			assert.ok(upstreamDir);
			ageTaskRecord(agentDir, upstream.taskId, 15);
			await callTool(loadExtension(), "subagent", { action: "start", role: "scout", task: "" }, sessionContext("v1-office-auto-sweep", projectDir));
			const autoCleaned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: upstream.taskId },
				sessionContext("v1-office-auto-cleanup", projectDir),
			);
			assert.equal(autoCleaned.status, "completed");
			assert.equal(autoCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(join(upstreamDir, "run")), false);
			assert.equal(existsSync(upstream.workspace.sessionFile), false);
			assert.equal(existsSync(staged.path), false);
			assert.equal(existsSync(join(upstreamDir, "task.json")), true);
			assert.equal(readFileSync(target, "utf-8"), OFFICE_CONTENT, "自动清理不得触碰已 Promotion 的目标");

			// pin 保护任务不被自动清理；取消 pin 后按保留期清理。
			const pinned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "run", role: "scout", task: "V1_PINNED answer directly", pin: true },
				sessionContext("v1-office-pinned", projectDir),
			);
			assert.equal(pinned.status, "completed");
			assert.equal(pinned.pinned, true);
			ageTaskRecord(agentDir, pinned.taskId, 20);
			await callTool(loadExtension(), "subagent", { action: "start", role: "scout", task: "" }, sessionContext("v1-office-pin-sweep", projectDir));
			const stillPinned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: pinned.taskId },
				sessionContext("v1-office-pinned-status", projectDir),
			);
			assert.equal(stillPinned.pinned, true);
			assert.equal(existsSync(pinned.workspace.sessionFile), true);
			const unpinned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "pin", taskId: pinned.taskId, pin: false },
				sessionContext("v1-office-unpin", projectDir),
			);
			assert.equal(unpinned.pinned, false);
			const pinnedCleaned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: pinned.taskId },
				sessionContext("v1-office-unpin-status", projectDir),
			);
			assert.equal(pinnedCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(pinned.workspace.sessionFile), false);

			// summary-only：只保留状态/最终摘要，删除日志、session 与详细输入。
			const summary = await callTool(
				loadExtension(),
				"subagent",
				{ action: "run", role: "scout", task: "V1_SUMMARY_ONLY answer directly", summaryOnly: true },
				sessionContext("v1-office-summary-only", projectDir),
			);
			assert.equal(summary.status, "completed");
			assert.equal(summary.summaryOnly, true);
			assert.match(summary.result.output, /V1_SUMMARY_ONLY-complete/);
			assert.equal(summary.cleanup?.trigger, "summary-only");
			const summaryDir = findTaskDir(agentDir, summary.taskId);
			assert.ok(summaryDir);
			assert.equal(existsSync(join(summaryDir, "run")), false);
			const summaryRecord = JSON.parse(readFileSync(join(summaryDir, "task.json"), "utf-8"));
			assert.equal(summaryRecord.input?.task, undefined);
			assert.equal(summaryRecord.input?.taskRedacted, true);
			assert.equal(JSON.stringify(summaryRecord).includes("answer directly"), false);
			assert.equal(readFileSync(target, "utf-8"), OFFICE_CONTENT);
		},
	);

	test(
		"调度与恢复：并发/FIFO/多 workspace 轮转、Supervisor 重启 Recovery Evidence 核验不重跑、取消终态",
		{ timeout: 120000 },
		async () => {
			writeConfig(agentDir, { scheduling: { maxRunningPerWorkspace: 1, maxRunningPerSupervisor: 1 } });
			const projectA = tempDir("subagent-v1-sched-a-");
			const projectB = tempDir("subagent-v1-sched-b-");
			writeFile(join(projectA, "fixture.txt"), "fixture-alpha-42\n");
			writeFile(join(projectB, "fixture.txt"), "fixture-alpha-42\n");
			const ctxA = sessionContext("v1-sched-a", projectA);
			const ctxB = sessionContext("v1-sched-b", projectB);

			const extension = loadExtension();
			const a1 = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "scout", task: "V1_SCHED_A1 first workspace A task" },
				ctxA,
			);
			await modelFixture.waitForActiveMarker("V1_SCHED_A1");
			const a2 = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "scout", task: "V1_SCHED_A2 second workspace A task" },
				ctxA,
			);
			const b1 = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "scout", task: "V1_SCHED_B1 first workspace B task" },
				ctxB,
			);
			assert.equal((await callTool(extension, "subagent", { action: "status", taskId: a2.taskId }, ctxA)).status, "queued");
			assert.equal((await callTool(extension, "subagent", { action: "status", taskId: b1.taskId }, ctxB)).status, "queued");

			modelFixture.release("V1_SCHED_A1");
			await modelFixture.waitForActiveMarker("V1_SCHED_B1");
			assert.equal(modelFixture.requestCount("V1_SCHED_A2"), 0, "跨 workspace 竞争全局名额应轮转而不是先放行同 workspace A2");
			const a1Done = await callTool(extension, "subagent", { action: "await", taskId: a1.taskId, timeoutMs: 20000 }, ctxA);
			assert.equal(a1Done.status, "completed");

			modelFixture.release("V1_SCHED_B1");
			await modelFixture.waitForActiveMarker("V1_SCHED_A2");
			const b1Done = await callTool(extension, "subagent", { action: "await", taskId: b1.taskId, timeoutMs: 20000 }, ctxB);
			assert.equal(b1Done.status, "completed");

			modelFixture.release("V1_SCHED_A2");
			const a2Done = await callTool(extension, "subagent", { action: "await", taskId: a2.taskId, timeoutMs: 20000 }, ctxA);
			assert.equal(a2Done.status, "completed");
			assert.deepEqual(
				modelFixture
					.requestMarkers()
					.filter((marker) => marker.startsWith("V1_SCHED_")),
				["V1_SCHED_A1", "V1_SCHED_B1", "V1_SCHED_A2"],
				"调度顺序应为 A1 -> B1 -> A2（轮转且同 workspace FIFO）",
			);

			// Supervisor 重启：真实运行中 Run 的 Recovery Evidence 相互核验后继续观察，且不自动重跑。
			writeConfig(agentDir, { scheduling: { maxRunningPerWorkspace: 1, maxRunningPerSupervisor: 2 } });
			const recoverRun = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "start",
					role: "scout",
					task: "V1_RECOVER_VALID run while Supervisor restarts",
				},
				ctxA,
			);
			await modelFixture.waitForMarker("V1_RECOVER_VALID");
			await waitFor(
				() => {
					const pid = readSupervisorPid(agentDir);
					return Boolean(pid && childProcessesOf(pid).length > 0);
				},
				10000,
				"running Pi RPC Executor under Supervisor",
			);
			await new Promise((resolve) => setTimeout(resolve, 400));
			const oldSupervisorPid = readSupervisorPid(agentDir);
			assert.ok(oldSupervisorPid);
			const executorPid = childProcessesOf(oldSupervisorPid!)[0]?.pid;
			assert.ok(executorPid, "重启前应有正在运行的 Pi RPC Executor");

			process.kill(oldSupervisorPid!, "SIGKILL");
			await waitFor(() => !isProcessAlive(oldSupervisorPid!), 4000, "old Supervisor to die");
			assert.equal(isProcessAlive(executorPid!), true, "Supervisor 崩溃后真实 Executor 应继续运行");

			const afterRestart = loadExtension();
			const statusCtx = sessionContext("v1-recovery-status", projectA);
			const recoveredStatus = await callTool(
				afterRestart,
				"subagent",
				{ action: "status", taskId: recoverRun.taskId },
				statusCtx,
			);
			assert.notEqual(recoveredStatus.status, "orphaned", `可核验 Run 不应 orphaned: ${recoveredStatus.reason}`);
			assert.ok(
				recoveredStatus.validation.evidence.some((line: string) => /Recovery Evidence verified/i.test(line)),
			);
			assert.ok(["running", "completed"].includes(recoveredStatus.status));
			const newSupervisorPid = readSupervisorPid(agentDir);
			assert.ok(newSupervisorPid && newSupervisorPid !== oldSupervisorPid);

			const recovered = await callTool(
				afterRestart,
				"subagent",
				{ action: "await", taskId: recoverRun.taskId, timeoutMs: 20000 },
				statusCtx,
			);
			assert.equal(recovered.status, "completed");
			assert.equal(recovered.taskId, recoverRun.taskId);
			assert.equal(recovered.runId, recoverRun.runId);
			assert.match(recovered.result.output, /V1 recovery complete/);
			assert.equal(modelFixture.requestCount("V1_RECOVER_VALID"), 1, "恢复观察不得重新提交 prompt 或自动重跑");
			const afterRecovery = await callTool(
				afterRestart,
				"subagent",
				{ action: "start", role: "scout", task: "V1_AFTER_RECOVERY run after Supervisor recovery" },
				statusCtx,
			);
			const afterRecoveryDone = await callTool(
				afterRestart,
				"subagent",
				{ action: "await", taskId: afterRecovery.taskId, timeoutMs: 20000 },
				statusCtx,
			);
			assert.equal(afterRecoveryDone.status, "completed");

			// 取消为终态：保留部分输出与 session 证据，且不能 resume。
			const cancelRun = await callTool(
				afterRestart,
				"subagent",
				{ action: "start", role: "scout", task: "V1_CANCEL_TASK wait for explicit cancel" },
				statusCtx,
			);
			await modelFixture.waitForMarker("V1_CANCEL_TASK");
			const cancelled = await callTool(
				afterRestart,
				"subagent",
				{ action: "cancel", taskId: cancelRun.taskId },
				statusCtx,
			);
			assert.equal(cancelled.status, "cancelled");
			assert.ok(cancelled.validation.evidence.some((line: string) => /Partial output retained/i.test(line)));
			const resumeCancelled = await callTool(
				afterRestart,
				"subagent",
				{ action: "resume", taskId: cancelRun.taskId },
				statusCtx,
			);
			assert.equal(resumeCancelled.status, "cancelled");
			assert.match(resumeCancelled.reason ?? "", /cannot resume/i);
		},
	);
});
