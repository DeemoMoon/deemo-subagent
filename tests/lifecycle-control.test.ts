/**
 * Ticket 04 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` 的 pause/resume/cancel 等生命周期动作，
 * 验证真实 Supervisor -> OS-local IPC -> 真实 Pi RPC child process（持久 session）
 * 上的暂停、恢复、取消进程组、超时、终态拒绝恢复与默认不自动重试。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFile(filePath: string, content: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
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
		id: "chatcmpl-lifecycle",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

const TASK_MARKERS = [
	"PAUSE_TASK",
	"CANCEL_TASK",
	"HANG_TASK",
	"RETRY_NO_AUTO",
	"FAIL_TASK",
	"COMPLETE_TASK",
];

interface ModelFixture {
	baseUrl: string;
	requests: any[];
	partialMarkers: Set<string>;
	attempts: Map<string, number>;
	close(): Promise<void>;
}

function markerFor(messages: any[]): string | undefined {
	const serialized = JSON.stringify(messages);
	return TASK_MARKERS.find((marker) => serialized.includes(marker));
}

function lastUserText(messages: any[]): string {
	const users = messages.filter((message) => message.role === "user");
	const last = users[users.length - 1];
	if (!last) return "";
	return typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "");
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const partialMarkers = new Set<string>();
	const attempts = new Map<string, number>();
	const openResponses = new Set<ServerResponse>();
	const sockets = new Set<any>();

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
			const marker = markerFor(messages);
			const userText = lastUserText(messages);
			const continuation = userText.includes("Continue the paused task");

			const sendComplete = (text: string, delayMs = 0) => {
				const write = () => {
					if (res.writableEnded || res.destroyed) return;
					res.statusCode = 200;
					res.setHeader("content-type", "text/event-stream");
					res.setHeader("cache-control", "no-cache");
					res.setHeader("connection", "keep-alive");
					res.write(completionChunk({ role: "assistant", content: "" }, null));
					res.write(completionChunk({ content: text }, null));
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
				if (delayMs > 0) setTimeout(write, delayMs);
				else write();
			};

			const startPartial = (text: string) => {
				res.statusCode = 200;
				res.setHeader("content-type", "text/event-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("connection", "keep-alive");
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: text }, null));
				openResponses.add(res);
				res.on("close", () => openResponses.delete(res));
				if (marker) partialMarkers.add(marker);
			};

			if (marker === "PAUSE_TASK") {
				if (continuation) {
					const kept = JSON.stringify(messages).includes("PAUSE_TASK");
					sendComplete(`resumed-complete fixture-alpha-42 context=${kept ? "kept" : "lost"}`, 250);
				} else {
					startPartial("partial-before-pause ");
				}
				return;
			}

			if (marker === "CANCEL_TASK") {
				startPartial("partial-cancel-evidence ");
				return;
			}

			if (marker === "HANG_TASK") {
				startPartial("partial-hang-evidence ");
				return;
			}

			if (marker === "RETRY_NO_AUTO") {
				const attempt = (attempts.get(marker) ?? 0) + 1;
				attempts.set(marker, attempt);
				if (attempt === 1) {
					res.statusCode = 529;
					res.setHeader("content-type", "application/json");
					res.end(JSON.stringify({ error: { message: "fixture overloaded once" } }));
					return;
				}
				sendComplete("retry-explicit-complete fixture-alpha-42");
				return;
			}

			if (marker === "FAIL_TASK") {
				res.statusCode = 400;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ error: { message: "fixture non-retryable failure" } }));
				return;
			}

			sendComplete("completed-ok fixture-alpha-42");
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	return {
		baseUrl,
		requests,
		partialMarkers,
		attempts,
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

function sessionContext(sessionId: string, cwd: string): any {
	return {
		cwd,
		model: { provider: "testfixture", id: "tracer-model" },
		thinkingLevel: "off",
		hasUI: false,
		ui: { notify: () => undefined },
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => join(cwd, ".pi", "sessions", `${sessionId}.jsonl`),
			getCwd: () => cwd,
		},
	};
}

async function callTool(
	extension: LoadedExtension,
	params: Record<string, unknown>,
	ctx: any,
): Promise<any> {
	const tool = extension.tools.get("subagent");
	assert.ok(tool, "subagent 工具必须已注册");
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

function requestCountForMarker(requests: any[], marker: string): number {
	return requests.filter((request) => JSON.stringify(request.messages ?? []).includes(marker)).length;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Timed out waiting for ${label}`);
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

function readSupervisorPid(agentDir: string): number | undefined {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	if (!existsSync(pidFile)) return undefined;
	const pid = Number(readFileSync(pidFile, "utf-8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function childProcessesOf(parentPid: number): ProcessInfo[] {
	return listProcesses().filter((process) => process.ppid === parentPid);
}

function findJsonlUnder(root: string): string[] {
	const results: string[] = [];
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile() && entry.name.endsWith(".jsonl")) results.push(full);
		}
	}
	return results;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("Ticket 04：暂停、恢复、取消与超时生命周期", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-lifecycle-agent-");
		projectDir = tempDir("subagent-lifecycle-project-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"pause 确认 session 保存后进入 suspended 并关闭 Executor，resume 用新 RPC 进程打开同一 session 与 Run Workspace",
		{ timeout: 60000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-pause", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "PAUSE_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			assert.ok(started.taskId);
			assert.ok(started.runId);
			assert.ok(["running", "queued"].includes(started.status));

			await waitFor(
				() => modelFixture.partialMarkers.has("PAUSE_TASK"),
				15000,
				"first PAUSE_TASK model stream",
			);
			const supervisorPid = readSupervisorPid(agentDir);
			assert.ok(supervisorPid, "Supervisor 应该在运行");
			const beforeProcesses = childProcessesOf(supervisorPid!);
			assert.ok(beforeProcesses.length >= 1, "pause 前应有正在运行的 Pi RPC Executor");
			const beforePid = beforeProcesses[0].pid;

			const paused = await callTool(
				extension,
				{ action: "pause", taskId: started.taskId },
				ctx,
			);
			assert.equal(paused.status, "suspended");
			assert.equal(paused.taskId, started.taskId);
			assert.equal(paused.runId, started.runId);
			assert.equal(paused.workspace.cwd, projectDir);
			assert.ok(paused.workspace.sessionFile, "suspended Run 保留 Pi session 引用");
			assert.equal(existsSync(paused.workspace.sessionFile), true);
			assert.match(readFileSync(paused.workspace.sessionFile, "utf-8"), /PAUSE_TASK/);
			assert.ok(
				paused.validation.evidence.some((line: string) => /session saved/i.test(line)),
				"pause 必须在证据中记录 session 保存确认",
			);
			assert.ok(
				paused.audit.some((entry: any) => entry.action === "pause" && entry.sessionId === "session-pause"),
			);

			await waitFor(
				() => childProcessesOf(supervisorPid!).length === 0,
				5000,
				"paused Executor RPC process to exit",
			);

			const statusWhileSuspended = await callTool(
				extension,
				{ action: "status", taskId: started.taskId },
				ctx,
			);
			assert.equal(statusWhileSuspended.status, "suspended");

			const resumed = await callTool(
				extension,
				{ action: "resume", taskId: started.taskId },
				ctx,
			);
			assert.equal(resumed.status, "running");
			assert.equal(resumed.taskId, started.taskId);
			assert.equal(resumed.runId, started.runId);
			assert.equal(resumed.workspace.sessionFile, paused.workspace.sessionFile);
			assert.equal(resumed.workspace.cwd, paused.workspace.cwd);
			assert.ok(
				resumed.audit.some((entry: any) => entry.action === "resume" && entry.sessionId === "session-pause"),
			);

			await waitFor(
				() => childProcessesOf(supervisorPid!).length >= 1,
				5000,
				"resumed Executor RPC process to start",
			);
			const resumedProcesses = childProcessesOf(supervisorPid!);
			assert.notEqual(resumedProcesses[0].pid, beforePid, "resume 必须启动新的 RPC 进程");

			const completed = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(completed.status, "completed");
			assert.equal(completed.taskId, started.taskId);
			assert.equal(completed.runId, started.runId);
			assert.match(completed.result.output, /resumed-complete/);
			assert.match(completed.result.output, /context=kept/);
			assert.equal(completed.workspace.sessionFile, paused.workspace.sessionFile);
			assert.equal(existsSync(completed.workspace.sessionFile), true);
			const sessionContent = readFileSync(completed.workspace.sessionFile, "utf-8");
			assert.match(sessionContent, /PAUSE_TASK/);
			assert.match(sessionContent, /Continue the paused task/);
			assert.equal(requestCountForMarker(modelFixture.requests, "PAUSE_TASK"), 2);

			const list = await callTool(extension, { action: "list" }, ctx);
			assert.equal(
				list.tasks.filter((card: any) => card.runId === started.runId).length,
				1,
				"resume 不能创建新的 Task Run",
			);
		},
	);

	test(
		"超时进入终态 timed-out，保留部分输出且不能 resume、不自动重试",
		{ timeout: 30000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-timeout-lifecycle", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "HANG_TASK Read fixture.txt and report its exact contents.",
					timeoutMs: 1000,
				},
				ctx,
			);
			assert.equal(started.status, "running");

			const timedOut = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(timedOut.status, "timed-out");
			assert.equal(timedOut.taskId, started.taskId);
			assert.equal(timedOut.runId, started.runId);
			assert.match(timedOut.reason, /timed out/i);
			assert.match(timedOut.result.output, /partial-hang-evidence/);
			assert.ok(
				timedOut.validation.evidence.some((line: string) => /timed out/i.test(line)),
				"timed-out 证据应说明超时",
			);
			assert.ok(timedOut.workspace.sessionFile && existsSync(timedOut.workspace.sessionFile));

			const requestsBefore = requestCountForMarker(modelFixture.requests, "HANG_TASK");
			const rejected = await callTool(
				extension,
				{ action: "resume", taskId: started.taskId },
				ctx,
			);
			assert.equal(rejected.status, "timed-out");
			assert.match(rejected.reason, /cannot resume/i);
			await new Promise((resolve) => setTimeout(resolve, 300));
			const statusAfter = await callTool(
				extension,
				{ action: "status", taskId: started.taskId },
				ctx,
			);
			assert.equal(statusAfter.status, "timed-out");
			assert.equal(requestCountForMarker(modelFixture.requests, "HANG_TASK"), requestsBefore);
		},
	);

	test(
		"默认不自动重试失败任务；重做必须创建新的 Task Run",
		{ timeout: 30000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-no-retry", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "RETRY_NO_AUTO Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			const failed = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(failed.status, "failed");
			assert.ok(failed.reason, "failed 应包含可理解的原因");
			assert.equal(requestCountForMarker(modelFixture.requests, "RETRY_NO_AUTO"), 1);

			const rejected = await callTool(
				extension,
				{ action: "resume", taskId: started.taskId },
				ctx,
			);
			assert.equal(rejected.status, "failed");
			assert.match(rejected.reason, /cannot resume/i);

			await new Promise((resolve) => setTimeout(resolve, 600));
			assert.equal(requestCountForMarker(modelFixture.requests, "RETRY_NO_AUTO"), 1);
			const stillFailed = await callTool(
				extension,
				{ action: "status", taskId: started.taskId },
				ctx,
			);
			assert.equal(stillFailed.status, "failed");
			assert.equal(requestCountForMarker(modelFixture.requests, "RETRY_NO_AUTO"), 1);

			const redone = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "RETRY_NO_AUTO Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			assert.notEqual(redone.taskId, started.taskId);
			assert.notEqual(redone.runId, started.runId);
			const completed = await callTool(
				extension,
				{ action: "await", taskId: redone.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(completed.status, "completed");
			assert.match(completed.result.output, /retry-explicit-complete/);
			assert.equal(requestCountForMarker(modelFixture.requests, "RETRY_NO_AUTO"), 2);
		},
	);

	test(
		"blocked/completed/failed/cancelled 均为终态且不能 resume；suspended 可直接 cancel",
		{ timeout: 30000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-terminal", projectDir);

			const blockedStart = await callTool(
				extension,
				{ action: "start", role: "scout", task: "" },
				ctx,
			);
			assert.equal(blockedStart.status, "blocked");
			const blockedResume = await callTool(
				extension,
				{ action: "resume", taskId: blockedStart.taskId },
				ctx,
			);
			assert.equal(blockedResume.status, "blocked");
			assert.match(blockedResume.reason, /cannot resume/i);

			const completeStart = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "COMPLETE_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			const completed = await callTool(
				extension,
				{ action: "await", taskId: completeStart.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(completed.status, "completed");
			const completedRequests = requestCountForMarker(modelFixture.requests, "COMPLETE_TASK");
			const completedResume = await callTool(
				extension,
				{ action: "resume", taskId: completeStart.taskId },
				ctx,
			);
			assert.equal(completedResume.status, "completed");
			assert.match(completedResume.reason, /cannot resume/i);
			assert.equal(requestCountForMarker(modelFixture.requests, "COMPLETE_TASK"), completedRequests);

			const failedStart = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "FAIL_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			const failed = await callTool(
				extension,
				{ action: "await", taskId: failedStart.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(failed.status, "failed");
			const failedResume = await callTool(
				extension,
				{ action: "resume", taskId: failedStart.taskId },
				ctx,
			);
			assert.equal(failedResume.status, "failed");
			assert.match(failedResume.reason, /cannot resume/i);

			modelFixture.partialMarkers.delete("PAUSE_TASK");
			const pauseStart = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "PAUSE_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			await waitFor(
				() => modelFixture.partialMarkers.has("PAUSE_TASK"),
				15000,
				"second PAUSE_TASK model stream",
			);
			const paused = await callTool(
				extension,
				{ action: "pause", taskId: pauseStart.taskId },
				ctx,
			);
			assert.equal(paused.status, "suspended");
			const cancelled = await callTool(
				extension,
				{ action: "cancel", taskId: pauseStart.taskId },
				ctx,
			);
			assert.equal(cancelled.status, "cancelled");
			assert.equal(cancelled.taskId, pauseStart.taskId);
			assert.equal(cancelled.runId, pauseStart.runId);
			assert.ok(cancelled.workspace.sessionFile && existsSync(cancelled.workspace.sessionFile));
			assert.match(cancelled.result.output, /partial-before-pause|resumed/);
			const cancelledResume = await callTool(
				extension,
				{ action: "resume", taskId: pauseStart.taskId },
				ctx,
			);
			assert.equal(cancelledResume.status, "cancelled");
			assert.match(cancelledResume.reason, /cannot resume/i);

			const pauseCompleted = await callTool(
				extension,
				{ action: "pause", taskId: completeStart.taskId },
				ctx,
			);
			assert.equal(pauseCompleted.status, "completed");
			assert.match(pauseCompleted.reason, /cannot pause/i);
		},
	);

	test(
		"pause 无法确认 Pi session 保存时不伪造 suspended，且不破坏健康运行中的 Task Run",
		{ timeout: 30000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-pause-nosave", projectDir);
			modelFixture.partialMarkers.delete("PAUSE_TASK");
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "PAUSE_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			await waitFor(
				() => modelFixture.partialMarkers.has("PAUSE_TASK"),
				15000,
				"PAUSE_TASK stream before session removal",
			);
			const sessionFiles = findJsonlUnder(join(agentDir, "subagent-supervisor")).filter((file) =>
				file.includes(started.taskId),
			);
			assert.ok(sessionFiles.length >= 1, "应能定位 Task Run 的持久 session 文件");
			const runDir = dirname(sessionFiles[0]);
			const supervisorPid = readSupervisorPid(agentDir);
			assert.ok(supervisorPid);
			const beforePids = childProcessesOf(supervisorPid!).map((entry) => entry.pid);
			assert.ok(beforePids.length >= 1, "pause 失败前应有运行中的 Executor");
			let paused: any;
			try {
				for (const file of sessionFiles) unlinkSync(file);
				chmodSync(runDir, 0o500);
				paused = await callTool(
					extension,
					{ action: "pause", taskId: started.taskId },
					ctx,
				);
				assert.notEqual(paused.status, "suspended", "session 保存不可确认时不能伪造 suspended");
				assert.equal(paused.status, "running", "pause 无法确认时必须保持健康运行而非伪造 failed");
				assert.match(paused.reason, /session|confirm|pause/i);
				const status = await callTool(
					extension,
					{ action: "status", taskId: started.taskId },
					ctx,
				);
				assert.equal(status.status, "running");
				assert.ok(
					childProcessesOf(supervisorPid!).some((entry) => beforePids.includes(entry.pid)),
					"pause 失败后原 Executor 必须继续存活",
				);
			} finally {
				chmodSync(runDir, 0o700);
			}
			const cancelled = await callTool(
				extension,
				{ action: "cancel", taskId: started.taskId },
				ctx,
			);
			assert.equal(cancelled.status, "cancelled", "pause 失败后仍应允许 retry/cancel");
			await waitFor(
				() => childProcessesOf(supervisorPid!).length === 0,
				5000,
				"cancelled Executor process to exit",
			);
		},
	);

	test(
		"cancel 先正常终止，默认 5 秒宽限期后强杀整个进程组，并保留部分输出与 session",
		{ timeout: 30000 },
		async () => {
			const wrapperDir = tempDir("subagent-cancel-wrapper-");
			const wrapperPath = join(wrapperDir, "pi-wrapper.sh");
			const stubbornFile = join(wrapperDir, "stubborn.pid");
			const realPi = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf-8" }).trim();
			writeFile(
				wrapperPath,
				[
					"#!/usr/bin/env bash",
					"set -euo pipefail",
					'if [ -n "${PI_SUBAGENT_STUBBORN_PID_FILE:-}" ]; then',
					'  "$PI_SUBAGENT_NODE_BIN" -e \'const fs=require("fs"); process.on("SIGTERM",()=>{}); fs.appendFileSync(process.env.PI_SUBAGENT_STUBBORN_PID_FILE, String(process.pid)+"\\n"); setInterval(()=>{},1000);\' &',
					"fi",
					'exec "$PI_SUBAGENT_REAL_PI" "$@"',
				].join("\n") + "\n",
			);
			chmodSync(wrapperPath, 0o755);

			const agentDir2 = tempDir("subagent-cancel-agent-");
			const projectDir2 = tempDir("subagent-cancel-project-");
			writeModelsConfig(agentDir2, modelFixture.baseUrl);
			writeFile(join(projectDir2, "fixture.txt"), "fixture-alpha-42\n");

			const prevBin = process.env.PI_SUBAGENT_PI_BIN;
			const prevReal = process.env.PI_SUBAGENT_REAL_PI;
			const prevStubborn = process.env.PI_SUBAGENT_STUBBORN_PID_FILE;
			const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir2;
			process.env.PI_SUBAGENT_PI_BIN = wrapperPath;
			process.env.PI_SUBAGENT_REAL_PI = realPi;
			process.env.PI_SUBAGENT_STUBBORN_PID_FILE = stubbornFile;

			let stubbornPid: number | undefined;
			try {
				modelFixture.partialMarkers.delete("CANCEL_TASK");
				const extension = loadExtension();
				const ctx = sessionContext("session-cancel", projectDir2);
				const started = await callTool(
					extension,
					{
						action: "start",
						role: "scout",
						task: "CANCEL_TASK Read fixture.txt and report its exact contents.",
					},
					ctx,
				);
				await waitFor(
					() => modelFixture.partialMarkers.has("CANCEL_TASK"),
					15000,
					"CANCEL_TASK model stream",
				);
				await waitFor(
					() => existsSync(stubbornFile) && readFileSync(stubbornFile, "utf-8").trim().length > 0,
					5000,
					"stubborn descendant process",
				);
				stubbornPid = Number(readFileSync(stubbornFile, "utf-8").trim().split("\n")[0]);
				assert.ok(isProcessAlive(stubbornPid), "fixture 后代进程应在运行");
				const supervisorPid2 = readSupervisorPid(agentDir2);
				assert.ok(supervisorPid2);

				const startedAt = Date.now();
				const cancelled = await callTool(
					extension,
					{ action: "cancel", taskId: started.taskId },
					ctx,
				);
				const elapsed = Date.now() - startedAt;
				assert.equal(cancelled.status, "cancelled");
				assert.equal(cancelled.taskId, started.taskId);
				assert.equal(cancelled.runId, started.runId);
				assert.ok(elapsed >= 4500, `cancel 应等待默认 5 秒宽限期，实际 ${elapsed}ms`);
				assert.match(cancelled.result.output, /partial-cancel-evidence/);
				assert.ok(cancelled.workspace.sessionFile && existsSync(cancelled.workspace.sessionFile));
				assert.ok(
					cancelled.validation.evidence.some((line: string) => /SIGKILL sent to the process group/i.test(line)),
					"cancel 证据应记录宽限期后用 SIGKILL 终止进程组",
				);
				assert.ok(
					cancelled.validation.evidence.some((line: string) => /Partial output retained/i.test(line)),
				);
				await waitFor(() => !isProcessAlive(stubbornPid!), 3000, "stubborn descendant to be killed");
				await waitFor(() => childProcessesOf(supervisorPid2!).length === 0, 3000, "Executor group to exit");

				const rejected = await callTool(
					extension,
					{ action: "resume", taskId: started.taskId },
					ctx,
				);
				assert.equal(rejected.status, "cancelled");
				assert.match(rejected.reason, /cannot resume/i);
			} finally {
				if (stubbornPid && isProcessAlive(stubbornPid)) {
					try {
						process.kill(stubbornPid, "SIGKILL");
					} catch {
						/* already gone */
					}
				}
				stopSupervisorForCleanup(agentDir2);
				if (prevBin === undefined) delete process.env.PI_SUBAGENT_PI_BIN;
				else process.env.PI_SUBAGENT_PI_BIN = prevBin;
				if (prevReal === undefined) delete process.env.PI_SUBAGENT_REAL_PI;
				else process.env.PI_SUBAGENT_REAL_PI = prevReal;
				if (prevStubborn === undefined) delete process.env.PI_SUBAGENT_STUBBORN_PID_FILE;
				else process.env.PI_SUBAGENT_STUBBORN_PID_FILE = prevStubborn;
				if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
				else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
			}
		},
	);
});
