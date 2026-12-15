/**
 * Ticket 02 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` 的 start/status/await/list，验证真实
 * Supervisor 持久化、跨父 Pi 会话读取、Task Scope 隔离、多会话来源审计、
 * await 超时不取消任务，以及后台完成的非上下文 UI 通知。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
	sendMessageCalls: () => number;
	appendEntryCalls: () => number;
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

function completionChunk(delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, number>): string {
	return sse({
		id: "chatcmpl-control",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

interface ModelFixture {
	baseUrl: string;
	requests: any[];
	close(): Promise<void>;
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
			const toolMessages = messages.filter((message) => message.role === "tool");
			const hasToolResult = toolMessages.length > 0;
			const userText = messages
				.filter((message) => message.role === "user")
				.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
				.join("\n");

			const respond = () => {
				res.statusCode = 200;
				res.setHeader("content-type", "text/event-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("connection", "keep-alive");

				if (!hasToolResult) {
					res.write(
						completionChunk(
							{
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: "call_read_fixture",
										type: "function",
										function: { name: "read", arguments: "" },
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
										function: { arguments: JSON.stringify({ path: "fixture.txt" }) },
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
					return;
				}

				const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
				const match = toolText.match(/fixture-alpha-42/);
				const answer = `Scout read fixture: ${match ? "fixture-alpha-42" : "missing"}`;
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: answer }, null));
				res.write(
					completionChunk({}, "stop", {
						prompt_tokens: 40,
						completion_tokens: 8,
						total_tokens: 48,
					}),
				);
				res.write("data: [DONE]\n\n");
				res.end();
			};

			if (userText.includes("SLOW_TASK") && !hasToolResult) {
				setTimeout(respond, 900);
			} else {
				respond();
			}
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	return {
		baseUrl,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	};
}

function loadExtension(): LoadedExtension {
	const tools = new Map<string, RegisteredTool>();
	let sendMessageCalls = 0;
	let appendEntryCalls = 0;
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		on: () => undefined,
		sendMessage: () => {
			sendMessageCalls++;
		},
		appendEntry: () => {
			appendEntryCalls++;
		},
	};
	subagent(pi as never);
	return {
		tools,
		sendMessageCalls: () => sendMessageCalls,
		appendEntryCalls: () => appendEntryCalls,
	};
}

interface SessionContextOptions {
	hasUI?: boolean;
	onNotify?: (message: string, type?: string) => void;
}

function sessionContext(sessionId: string, cwd: string, options: SessionContextOptions = {}): any {
	return {
		cwd,
		model: { provider: "testfixture", id: "tracer-model" },
		thinkingLevel: "off",
		hasUI: options.hasUI ?? false,
		ui: {
			notify: (message: string, type?: string) => {
				options.onNotify?.(message, type);
			},
		},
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

function requestCountFor(requests: any[], marker: string): number {
	return requests.filter((request) => JSON.stringify(request.messages ?? []).includes(marker)).length;
}

async function waitForSupervisorStop(agentDir: string): Promise<void> {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && existsSync(pidFile)) {
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
}

describe("Ticket 02：后台任务控制与 Task Scope", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDirA: string;
	let projectDirB: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-control-agent-");
		projectDirA = tempDir("subagent-control-project-a-");
		projectDirB = tempDir("subagent-control-project-b-");
		process.env.PI_CODING_AGENT_DIR = agentDir;

		writeFile(
			join(agentDir, "models.json"),
			JSON.stringify(
				{
					providers: {
						testfixture: {
							name: "Deterministic Local Fixture",
							api: "openai-completions",
							baseUrl: modelFixture.baseUrl,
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
		writeFile(join(projectDirA, "fixture.txt"), "fixture-alpha-42\n");
		writeFile(join(projectDirB, "fixture.txt"), "fixture-alpha-42\n");
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"start 立即返回稳定 Task/Run ID，status/await/list 可跨父会话读取，且只执行一次",
		{ timeout: 45000 },
		async () => {
			const sessionA = loadExtension();
			const ctxA = sessionContext("session-A", projectDirA);
			const start = await callTool(
				sessionA,
				{
					action: "start",
					role: "scout",
					task: "TASK-ONE Read fixture.txt and report its exact contents.",
				},
				ctxA,
			);
			assert.ok(start.taskId, "start 必须返回 Task ID");
			assert.ok(start.runId, "start 必须返回 Run ID");
			assert.ok(["running", "queued"].includes(start.status), `start 应返回后台非终态，实际 ${start.status}`);
			assert.equal(start.sourceSession, "session-A");

			const statusWhileActive = await callTool(
				sessionA,
				{ action: "status", taskId: start.taskId },
				ctxA,
			);
			assert.equal(statusWhileActive.taskId, start.taskId);
			assert.equal(statusWhileActive.runId, start.runId);

			const awaited = await callTool(
				sessionA,
				{ action: "await", taskId: start.taskId, timeoutMs: 20000 },
				ctxA,
			);
			assert.equal(awaited.status, "completed");
			assert.equal(awaited.taskId, start.taskId);
			assert.equal(awaited.runId, start.runId);
			assert.match(awaited.result.output, /fixture-alpha-42/);
			assert.equal(awaited.validation.passed, true);
			assert.deepEqual(awaited.limitations, []);
			assert.ok(awaited.workspace.sessionFile?.startsWith(agentDir));
			assert.equal(existsSync(awaited.workspace.sessionFile), true);

			const listA = await callTool(sessionA, { action: "list" }, ctxA);
			assert.ok(Array.isArray(listA.tasks));
			const listed = listA.tasks.find((card: any) => card.taskId === start.taskId);
			assert.ok(listed, "list 应包含当前 Task Scope 的任务");
			assert.equal(listed.runId, start.runId);

			// 父 Pi 会话重新打开：新的扩展实例与新的父 session，仍读取同一 Supervisor/Pi session。
			const sessionB = loadExtension();
			const ctxB = sessionContext("session-B", projectDirA);
			const statusFromB = await callTool(
				sessionB,
				{ action: "status", taskId: start.taskId },
				ctxB,
			);
			assert.equal(statusFromB.status, "completed");
			assert.equal(statusFromB.taskId, start.taskId);
			assert.equal(statusFromB.runId, start.runId);
			assert.equal(statusFromB.result.output, awaited.result.output);

			const awaitFromB = await callTool(
				sessionB,
				{ action: "await", taskId: start.taskId, timeoutMs: 2000 },
				ctxB,
			);
			assert.equal(awaitFromB.status, "completed");
			assert.equal(awaitFromB.runId, start.runId);

			const listB = await callTool(sessionB, { action: "list" }, ctxB);
			const listedFromB = listB.tasks.find((card: any) => card.taskId === start.taskId);
			assert.ok(listedFromB);

			// 所有读写/等待动作记录来源 session，且跨会话状态持久化。
			const audit = listedFromB.audit as Array<{ action: string; sessionId: string; timestamp: string }>;
			assert.ok(Array.isArray(audit));
			assert.ok(audit.some((entry) => entry.action === "start" && entry.sessionId === "session-A"));
			assert.ok(audit.some((entry) => entry.action === "await" && entry.sessionId === "session-A"));
			assert.ok(audit.some((entry) => entry.action === "list" && entry.sessionId === "session-A"));
			assert.ok(audit.some((entry) => entry.action === "status" && entry.sessionId === "session-B"));
			assert.ok(audit.some((entry) => entry.action === "await" && entry.sessionId === "session-B"));
			assert.ok(audit.some((entry) => entry.action === "list" && entry.sessionId === "session-B"));

			// 重复 status/await/list 不会重复执行同一 Task Run。
			assert.equal(requestCountFor(modelFixture.requests, "TASK-ONE"), 2);

			// 项目工作区不被 Supervisor 状态污染。
			assert.deepEqual(readdirSync(projectDirA).sort(), ["fixture.txt"]);
		},
	);

	test(
		"跨 Task Scope 的任务不可见也不可控",
		{ timeout: 45000 },
		async () => {
			const sessionInA = loadExtension();
			const ctxA = sessionContext("scope-a-session", projectDirA);
			const started = await callTool(
				sessionInA,
				{
					action: "start",
					role: "scout",
					task: "SCOPE-A Read fixture.txt and report its exact contents.",
				},
				ctxA,
			);
			const completed = await callTool(
				sessionInA,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctxA,
			);
			assert.equal(completed.status, "completed");

			const sessionInB = loadExtension();
			const ctxB = sessionContext("scope-b-session", projectDirB);
			const listB = await callTool(sessionInB, { action: "list" }, ctxB);
			assert.equal(
				listB.tasks.some((card: any) => card.taskId === started.taskId),
				false,
				"其他 Task Scope 的 list 不应看到该任务",
			);

			const statusB = await callTool(
				sessionInB,
				{ action: "status", taskId: started.taskId },
				ctxB,
			);
			assert.equal(statusB.status, "blocked");
			assert.match(statusB.reason ?? "", /Task Scope|not found/i);

			const awaitB = await callTool(
				sessionInB,
				{ action: "await", taskId: started.taskId, timeoutMs: 500 },
				ctxB,
			);
			assert.equal(awaitB.status, "blocked");
			assert.notEqual(awaitB.runId, started.runId, "跨 scope 拒绝时不能泄露或控制目标 Run");
		},
	);

	test(
		"await 超时返回当前状态且不取消任务，稍后继续 await 可获得完成结果",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-timeout", projectDirA);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "SLOW_TASK Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			assert.ok(["running", "queued"].includes(started.status));

			const timedOut = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 100 },
				ctx,
			);
			assert.equal(timedOut.taskId, started.taskId);
			assert.equal(timedOut.runId, started.runId);
			assert.ok(
				["running", "queued"].includes(timedOut.status),
				`await 超时应返回当前非终态，实际 ${timedOut.status}`,
			);
			assert.equal(timedOut.timedOut, true);

			const stillCurrent = await callTool(
				extension,
				{ action: "status", taskId: started.taskId },
				ctx,
			);
			assert.ok(["running", "queued"].includes(stillCurrent.status), "await 超时不应取消任务");

			const completed = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 30000 },
				ctx,
			);
			assert.equal(completed.status, "completed");
			assert.match(completed.result.output, /fixture-alpha-42/);
			assert.equal(requestCountFor(modelFixture.requests, "SLOW_TASK"), 2);
		},
	);

	test(
		"后台完成只在 Pi UI 发出非上下文通知，不向父模型上下文注入消息",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const notifications: Array<{ message: string; type?: string }> = [];
			const ctx = sessionContext("session-ui", projectDirA, {
				hasUI: true,
				onNotify: (message, type) => notifications.push({ message, type }),
			});
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "TASK-NOTIFY Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			const completed = await callTool(
				extension,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(completed.status, "completed");

			// 给后台 watcher 一个短窗口去接收同一完成事件；去重后仍应只有一条通知。
			await new Promise((resolve) => setTimeout(resolve, 100));
			assert.equal(notifications.length, 1);
			assert.match(notifications[0].message, new RegExp(started.taskId));
			assert.match(notifications[0].message, /completed/);
			assert.equal(extension.sendMessageCalls(), 0, "后台完成不能注入 LLM 上下文消息");
			assert.equal(extension.appendEntryCalls(), 0);
		},
	);

	test(
		"没有后续 await/status 调用时，后台完成也会通过 UI watcher 发出非上下文通知",
		{ timeout: 45000 },
		async () => {
			const uiExtension = loadExtension();
			const notifications: Array<{ message: string; type?: string }> = [];
			const uiCtx = sessionContext("session-ui-watch", projectDirA, {
				hasUI: true,
				onNotify: (message, type) => notifications.push({ message, type }),
			});
			const started = await callTool(
				uiExtension,
				{
					action: "start",
					role: "scout",
					task: "TASK-WATCH Read fixture.txt and report its exact contents.",
				},
				uiCtx,
			);

			const observer = loadExtension();
			const observerCtx = sessionContext("session-observer", projectDirA);
			const completed = await callTool(
				observer,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				observerCtx,
			);
			assert.equal(completed.status, "completed");

			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && notifications.length === 0) {
				await new Promise((resolve) => setTimeout(resolve, 40));
			}
			assert.equal(notifications.length, 1);
			assert.match(notifications[0].message, new RegExp(started.taskId));
			assert.match(notifications[0].message, /completed/);
			assert.equal(uiExtension.sendMessageCalls(), 0);
		},
	);

	test(
		"Supervisor 重启后仍能从 Supervisor-owned 持久存储读取已完成任务与审计",
		{ timeout: 45000 },
		async () => {
			const beforeRestart = loadExtension();
			const ctxBefore = sessionContext("session-before-restart", projectDirA);
			const started = await callTool(
				beforeRestart,
				{
					action: "start",
					role: "scout",
					task: "TASK-PERSIST Read fixture.txt and report its exact contents.",
				},
				ctxBefore,
			);
			const completed = await callTool(
				beforeRestart,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				ctxBefore,
			);
			assert.equal(completed.status, "completed");

			stopSupervisorForCleanup(agentDir);
			await waitForSupervisorStop(agentDir);

			const afterRestart = loadExtension();
			const ctxAfter = sessionContext("session-after-restart", projectDirA);
			const status = await callTool(
				afterRestart,
				{ action: "status", taskId: started.taskId },
				ctxAfter,
			);
			assert.equal(status.status, "completed");
			assert.equal(status.result.output, completed.result.output);
			assert.ok(status.audit.some((entry: any) => entry.action === "start" && entry.sessionId === "session-before-restart"));
			assert.ok(status.audit.some((entry: any) => entry.action === "status" && entry.sessionId === "session-after-restart"));

			const list = await callTool(afterRestart, { action: "list" }, ctxAfter);
			assert.ok(list.tasks.some((card: any) => card.taskId === started.taskId));
		},
	);
});
