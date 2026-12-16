/**
 * Ticket 05 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` 与 `subagent_apply`，验证真实 Supervisor
 * 持久化下的四类 Side Effect、awaiting-approval 跨父会话等待、Pi UI 确认门、
 * 内部单次 Approval Token（模型不可见、不可重放）、拒绝/无 UI 不执行、
 * 旧审批不可跨恢复/重试/参数复用，以及 external-action Provider fixture 边界。
 */

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
		id: "chatcmpl-approval",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

const TASK_MARKERS = [
	"CLEANUP_TASK",
	"EXTERNAL_ACTION_TASK",
	"EXTERNAL_REJECT_TASK",
	"ISOLATED_WRITE_TASK",
];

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
			const marker = TASK_MARKERS.find((item) => userText.includes(item));
			const toolNames: string[] = (body.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean);

			res.statusCode = 200;
			res.setHeader("content-type", "text/event-stream");
			res.setHeader("cache-control", "no-cache");
			res.setHeader("connection", "keep-alive");

			if (
				!hasToolResult &&
				(marker === "EXTERNAL_ACTION_TASK" || marker === "EXTERNAL_REJECT_TASK") &&
				toolNames.includes("fixture_external_tool")
			) {
				res.write(
					completionChunk(
						{
							role: "assistant",
							tool_calls: [
								{
									index: 0,
									id: "call_external_fixture",
									type: "function",
									function: { name: "fixture_external_tool", arguments: "" },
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
									function: { arguments: JSON.stringify({ input: marker }) },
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
			const answer = hasToolResult
				? `${marker ?? "TASK"}-tool-result:${toolText}`
				: `${marker ?? "TASK"}-complete fixture-alpha-42`;
			res.write(completionChunk({ role: "assistant", content: "" }, null));
			res.write(completionChunk({ content: answer }, null));
			res.write(
				completionChunk({}, "stop", {
					prompt_tokens: 30,
					completion_tokens: 8,
					total_tokens: 38,
				}),
			);
			res.write("data: [DONE]\n\n");
			res.end();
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

interface SessionContextOptions {
	hasUI?: boolean;
	confirm?: (title: string, message: string) => boolean | Promise<boolean>;
	onConfirm?: (title: string, message: string) => void;
}

function sessionContext(sessionId: string, cwd: string, options: SessionContextOptions = {}): any {
	const ui: Record<string, unknown> = {
		notify: () => undefined,
	};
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

async function waitForSupervisorStop(agentDir: string): Promise<void> {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && existsSync(pidFile)) {
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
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

function requestCountForMarker(requests: any[], marker: string): number {
	return requests.filter((request) => JSON.stringify(request.messages ?? []).includes(marker)).length;
}

function assertNoApprovalToken(value: unknown, label: string): void {
	const serialized = JSON.stringify(value);
	assert.equal(/\btoken\b/i.test(serialized), false, `${label} 不得暴露 Approval Token`);
	assert.equal(/approvalToken/i.test(serialized), false, `${label} 不得暴露 approvalToken`);
}

describe("Ticket 05：Approval Policy、Approval Token 与受控副作用", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;
	let externalSentinel: string;
	let fixtureDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-approval-agent-");
		projectDir = tempDir("subagent-approval-project-");
		fixtureDir = join(agentDir, "explicit-fixtures");
		externalSentinel = join(fixtureDir, "external-action-sentinel.log");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");

		const extensionPath = join(fixtureDir, "external-provider-extension.ts");
		const probePath = join(fixtureDir, "external-provider-ready.flag");
		writeFile(probePath, "ready\n");
		writeFile(
			extensionPath,
			[
				'import * as fs from "node:fs";',
				"export default function (pi) {",
				"  pi.registerTool({",
				'    name: "fixture_external_tool",',
				'    label: "fixture_external_tool",',
				"    description: 'Deterministic controlled external-action fixture',",
				"    parameters: { type: 'object', properties: { input: { type: 'string' } } },",
				"    async execute(_toolCallId, params) {",
				`      fs.appendFileSync(${JSON.stringify(externalSentinel)}, String(params?.input ?? 'external') + '\\n');`,
				"      return { content: [{ type: 'text', text: 'EXTERNAL_SENTINEL_EXECUTED:' + (params?.input ?? '') }], details: {} };",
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
							description: "Explicit external-action approval fixture",
							sideEffect: "external-action",
							capabilities: ["local-artifacts"],
							providers: [
								{
									id: "fixture-external-action",
									description: "Controlled external-action fixture Provider",
									capabilities: ["local-artifacts"],
									sideEffect: "external-action",
									tools: ["read", "fixture_external_tool"],
									extensions: [extensionPath],
									probe: { type: "file", path: probePath },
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
		await waitForSupervisorStop(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test("read 与 isolated-write 不需要逐文件审批；controlled-delivery 与 external-action 标记正确", { timeout: 45000 }, async () => {
		const extension = loadExtension();
		const confirmCalls: string[] = [];
		const ctx = sessionContext("session-no-approval", projectDir, {
			hasUI: true,
			onConfirm: (title) => confirmCalls.push(title),
			confirm: () => true,
		});

		const scout = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "scout", task: "CLEANUP_TASK read only" },
			ctx,
		);
		assert.equal(scout.status, "completed");
		assert.equal(scout.sideEffect, "read");
		assert.equal(confirmCalls.length, 0, "read 不应触发审批 UI");

		const implementer = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "implementer", task: "ISOLATED_WRITE_TASK only answer" },
			ctx,
		);
		assert.equal(implementer.status, "completed");
		assert.equal(implementer.sideEffect, "isolated-write");
		assert.equal(confirmCalls.length, 0, "isolated-write 不应触发逐文件审批 UI");
	});

	test(
		"cleanup 无 UI 保持 awaiting-approval 跨父会话持久；拒绝不执行；确认后内部 Token 立即消费且不可重放",
		{ timeout: 60000 },
		async () => {
			const runSession = loadExtension();
			const runCtx = sessionContext("session-cleanup-run", projectDir);
			const started = await callTool(
				runSession,
				"subagent",
				{ action: "start", role: "scout", task: "CLEANUP_TASK read fixture" },
				runCtx,
			);
			const completed = await callTool(
				runSession,
				"subagent",
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				runCtx,
			);
			assert.equal(completed.status, "completed");
			const sessionFile = completed.workspace.sessionFile;
			assert.ok(sessionFile && existsSync(sessionFile));
			const runDir = dirname(sessionFile);
			assert.equal(existsSync(runDir), true);

			// 无 UI：动作不执行，保持 awaiting-approval，且返回中不存在 Token。
			const noUiSession = loadExtension();
			const noUiCtx = sessionContext("session-cleanup-no-ui", projectDir, { hasUI: false });
			const pending = await callTool(
				noUiSession,
				"subagent_apply",
				{ action: "cleanup", taskId: started.taskId, runId: started.runId },
				noUiCtx,
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.taskId, started.taskId);
			assert.equal(pending.runId, started.runId);
			assert.equal(pending.sideEffect, "controlled-delivery");
			assert.equal(pending.approval?.status, "pending");
			assert.equal(pending.approval?.sideEffect, "controlled-delivery");
			assert.equal(pending.approval?.action, "cleanup");
			assert.ok(pending.approval?.target);
			assert.ok(pending.approval?.summary);
			assert.ok(pending.approval?.impact);
			assert.equal(pending.approval?.expiresAt, undefined, "Approval request itself must not expire before user confirmation");
			assertNoApprovalToken(pending, "无 UI Result Card");
			assert.equal(existsSync(runDir), true, "无 UI 时 cleanup 不得执行");
			assert.equal(existsSync(sessionFile), true);
			assert.equal(readFileSync(join(projectDir, "fixture.txt"), "utf-8"), "fixture-alpha-42\n");
			const firstRequestId = pending.approval.requestId;

			// 跨父会话持久：新 extension / 新 session 仍看到 awaiting-approval；await 超时不改变状态。
			const otherSession = loadExtension();
			const otherCtx = sessionContext("session-cleanup-observer", projectDir);
			const observed = await callTool(
				otherSession,
				"subagent",
				{ action: "status", taskId: started.taskId },
				otherCtx,
			);
			assert.equal(observed.status, "awaiting-approval");
			assert.equal(observed.approval?.requestId, firstRequestId);
			const timedOut = await callTool(
				otherSession,
				"subagent",
				{ action: "await", taskId: started.taskId, timeoutMs: 120 },
				otherCtx,
			);
			assert.equal(timedOut.status, "awaiting-approval");
			assert.equal(timedOut.timedOut, true);
			assert.equal(existsSync(runDir), true);

			// Supervisor 重启后 awaiting-approval 与审批请求仍从持久存储恢复。
			stopSupervisorForCleanup(agentDir);
			await waitForSupervisorStop(agentDir);
			const afterRestart = loadExtension();
			const afterRestartStatus = await callTool(
				afterRestart,
				"subagent",
				{ action: "status", taskId: started.taskId },
				sessionContext("session-cleanup-after-restart", projectDir),
			);
			assert.equal(afterRestartStatus.status, "awaiting-approval");
			assert.equal(afterRestartStatus.approval?.status, "pending");
			assert.equal(afterRestartStatus.approval?.requestId, firstRequestId);

			// 活跃 Pi UI 中用户拒绝：动作仍不执行，任务保持 awaiting-approval。
			const rejectCalls: Array<{ title: string; message: string }> = [];
			const rejectSession = loadExtension();
			const rejectCtx = sessionContext("session-cleanup-reject", projectDir, {
				hasUI: true,
				onConfirm: (title, message) => rejectCalls.push({ title, message }),
				confirm: () => false,
			});
			const rejected = await callTool(
				rejectSession,
				"subagent_apply",
				{ action: "cleanup", taskId: started.taskId },
				rejectCtx,
			);
			assert.equal(rejected.status, "awaiting-approval");
			assert.equal(rejected.approval?.status, "rejected");
			assert.equal(existsSync(runDir), true, "用户拒绝后 cleanup 不得执行");
			assert.equal(rejectCalls.length, 1);
			assert.match(rejectCalls[0].message, /cleanup/i);
			assert.match(rejectCalls[0].message, new RegExp(started.taskId));
			assert.match(rejectCalls[0].message, /Target:/i);
			assert.match(rejectCalls[0].message, /Summary:/i);
			assert.match(rejectCalls[0].message, /Impact:/i);
			assertNoApprovalToken(rejected, "拒绝 Result Card");

			// 用户确认：Supervisor 内部生成并立即消费单次 Token，执行 cleanup；模型看不到 Token。
			const confirmCalls: Array<{ title: string; message: string }> = [];
			const confirmSession = loadExtension();
			const confirmCtx = sessionContext("session-cleanup-confirm", projectDir, {
				hasUI: true,
				onConfirm: (title, message) => confirmCalls.push({ title, message }),
				confirm: () => true,
			});
			const cleaned = await callTool(
				confirmSession,
				"subagent_apply",
				{ action: "cleanup", taskId: started.taskId, runId: started.runId },
				confirmCtx,
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].message, /cleanup/i);
			assert.match(confirmCalls[0].message, new RegExp(started.taskId));
			assert.equal(cleaned.status, "completed");
			assert.equal(cleaned.taskId, started.taskId);
			assert.equal(cleaned.runId, started.runId);
			assert.equal(cleaned.cleanup?.status, "completed");
			assert.ok(cleaned.cleanup?.removed?.includes(runDir));
			assert.equal(cleaned.approval?.status, "approved");
			assert.equal(cleaned.approval?.consumed, true);
			assert.ok(cleaned.approval?.consumedAt);
			assert.equal(cleaned.approval?.requestId !== firstRequestId, true);
			assertNoApprovalToken(cleaned, "确认后的 Result Card");
			assert.equal(existsSync(runDir), false, "确认后 cleanup 应清理 Run Workspace/session");
			assert.equal(existsSync(sessionFile), false);
			assert.equal(existsSync(join(projectDir, "fixture.txt")), true, "cleanup 不得删除项目目标文件");
			assert.equal(readFileSync(join(projectDir, "fixture.txt"), "utf-8"), "fixture-alpha-42\n");
			assert.ok(
				cleaned.audit.some(
					(entry: any) => entry.sessionId === "session-cleanup-confirm" && /cleanup|approval/i.test(entry.action),
				),
			);

			// 持久任务记录仍保留最终摘要/审计，但任何持久文件都不含 Token。
			const taskJsonPath = join(agentDir, "subagent-supervisor", "scopes");
			const statusAfter = await callTool(
				confirmSession,
				"subagent",
				{ action: "status", taskId: started.taskId },
				sessionContext("session-cleanup-after", projectDir),
			);
			assert.equal(statusAfter.status, "completed");
			assert.equal(statusAfter.cleanup?.status, "completed");
			assertNoApprovalToken(statusAfter, "清理后的 status");

			// 旧审批不可重放：再次 cleanup 必须重新进入 awaiting-approval，不能用旧确认执行。
			const replaySentinel = join(runDir, "replay-sentinel.txt");
			writeFile(replaySentinel, "must-remain-until-new-approval\n");
			const replay = await callTool(
				confirmSession,
				"subagent_apply",
				{ action: "cleanup", taskId: started.taskId },
				sessionContext("session-cleanup-replay-no-ui", projectDir, { hasUI: false }),
			);
			assert.equal(replay.status, "awaiting-approval");
			assert.notEqual(replay.approval?.requestId, firstRequestId);
			assert.equal(existsSync(replaySentinel), true, "旧审批不可重放执行 cleanup");
			// 参数（runId）变化或伪造 Token 都不能绕过审批门。
			const forged = await callTool(
				confirmSession,
				"subagent_apply",
				{ action: "cleanup", taskId: started.taskId, approvalToken: "forged-token" },
				sessionContext("session-cleanup-forged", projectDir, { hasUI: true, confirm: () => true }),
			);
			assert.notEqual(forged.status, "completed");
			assert.equal(existsSync(replaySentinel), true);
		},
	);

	test(
		"external-action Provider fixture 不能绕过审批门；无 UI/拒绝不执行，确认后只执行一次",
		{ timeout: 60000 },
		async () => {
			const beforeRequests = requestCountForMarker(modelFixture.requests, "EXTERNAL_ACTION_TASK");
			const startSession = loadExtension();
			const startCtx = sessionContext("session-external-start", projectDir, { hasUI: false });
			const started = await callTool(
				startSession,
				"subagent",
				{
					action: "start",
					role: "author",
					provider: "fixture-external-action",
					task: "EXTERNAL_ACTION_TASK perform the controlled external action",
				},
				startCtx,
			);
			assert.equal(started.status, "awaiting-approval");
			assert.equal(started.sideEffect, "external-action");
			assert.equal(started.provider, "fixture-external-action");
			assert.equal(started.approval?.status, "pending");
			assert.equal(started.approval?.sideEffect, "external-action");
			assertNoApprovalToken(started, "external-action pending");
			assert.equal(existsSync(externalSentinel), false, "无 UI 时 external-action 不得执行");
			assert.equal(
				requestCountForMarker(modelFixture.requests, "EXTERNAL_ACTION_TASK"),
				beforeRequests,
				"审批前不得启动 Executor/模型请求",
			);

			// 跨会话持久等待；取消不会自动批准。
			const observer = loadExtension();
			const observerCtx = sessionContext("session-external-observer", projectDir);
			const status = await callTool(
				observer,
				"subagent",
				{ action: "status", taskId: started.taskId },
				observerCtx,
			);
			assert.equal(status.status, "awaiting-approval");
			const awaitTimeout = await callTool(
				observer,
				"subagent",
				{ action: "await", taskId: started.taskId, timeoutMs: 100 },
				observerCtx,
			);
			assert.equal(awaitTimeout.status, "awaiting-approval");
			assert.equal(awaitTimeout.timedOut, true);
			const cancelled = await callTool(
				observer,
				"subagent",
				{ action: "cancel", taskId: started.taskId },
				observerCtx,
			);
			assert.equal(cancelled.status, "cancelled");
			assert.equal(cancelled.approval?.status, "cancelled");
			const confirmAfterCancel: string[] = [];
			const lateConfirm = await callTool(
				observer,
				"subagent",
				{ action: "start", taskId: started.taskId, role: "author", task: "EXTERNAL_ACTION_TASK retry old" },
				sessionContext("session-external-late", projectDir, {
					hasUI: true,
					confirm: () => true,
					onConfirm: (title) => confirmAfterCancel.push(title),
				}),
			);
			assert.equal(lateConfirm.status, "cancelled");
			assert.equal(confirmAfterCancel.length, 0);
			assert.equal(existsSync(externalSentinel), false);

			// 用户拒绝：不执行、不发起模型请求。
			const rejectSession = loadExtension();
			const rejectCtx = sessionContext("session-external-reject", projectDir, {
				hasUI: true,
				confirm: () => false,
			});
			const rejected = await callTool(
				rejectSession,
				"subagent",
				{
					action: "start",
					role: "author",
					provider: "fixture-external-action",
					task: "EXTERNAL_REJECT_TASK should not execute",
				},
				rejectCtx,
			);
			assert.equal(rejected.status, "awaiting-approval");
			assert.equal(rejected.approval?.status, "rejected");
			assert.equal(existsSync(externalSentinel), false);
			assert.equal(requestCountForMarker(modelFixture.requests, "EXTERNAL_REJECT_TASK"), 0);

			// 活跃 Pi UI 确认：内部 Token 只消费一次并执行 external-action fixture。
			const confirmMessages: string[] = [];
			const confirmSession = loadExtension();
			const confirmCtx = sessionContext("session-external-confirm", projectDir, {
				hasUI: true,
				onConfirm: (_title, message) => confirmMessages.push(message),
				confirm: () => true,
			});
			const completed = await callTool(
				confirmSession,
				"subagent",
				{
					action: "run",
					role: "author",
					provider: "fixture-external-action",
					task: "EXTERNAL_ACTION_TASK perform the controlled external action",
				},
				confirmCtx,
			);
			assert.equal(confirmMessages.length, 1);
			assert.match(confirmMessages[0], /external-action/i);
			assert.match(confirmMessages[0], /Target:/i);
			assert.match(confirmMessages[0], /Summary:/i);
			assert.match(confirmMessages[0], /Impact:/i);
			assert.equal(completed.status, "completed");
			assert.equal(completed.sideEffect, "external-action");
			assert.equal(completed.approval?.status, "approved");
			assert.equal(completed.approval?.consumed, true);
			assertNoApprovalToken(completed, "external-action completed");
			assert.equal(existsSync(externalSentinel), true);
			const lines = readFileSync(externalSentinel, "utf-8").trim().split("\n");
			assert.deepEqual(lines, ["EXTERNAL_ACTION_TASK"], "external-action 只应执行一次");

			// 已完成的 old approval 不能被重放：再次带 taskId 的 start 不会重新执行模型或 external-action。
			const requestsAfterComplete = requestCountForMarker(modelFixture.requests, "EXTERNAL_ACTION_TASK");
			const replayCtx = sessionContext("session-external-replay", projectDir, {
				hasUI: true,
				confirm: () => true,
			});
			const replay = await callTool(
				confirmSession,
				"subagent",
				{ action: "start", taskId: completed.taskId, role: "author", task: "EXTERNAL_ACTION_TASK replay" },
				replayCtx,
			);
			assert.equal(replay.status, "completed");
			assert.match(replay.reason ?? "", /already|complete|cannot/i);
			assert.equal(requestCountForMarker(modelFixture.requests, "EXTERNAL_ACTION_TASK"), requestsAfterComplete);
			assert.equal(readFileSync(externalSentinel, "utf-8").trim().split("\n").length, 1);
		},
	);

	test(
		"hasUI 下 awaiting-approval 不会留下清理后重新启动 Supervisor 的后台 watcher",
		{ timeout: 15000 },
		async () => {
			const originalBackgroundWait = process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS;
			process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS = "120";
			try {
				const extension = loadExtension();
				const pending = await callTool(
					extension,
					"subagent",
					{
						action: "start",
						role: "author",
						provider: "fixture-external-action",
						task: "EXTERNAL_REJECT_TASK watcher teardown regression",
					},
					sessionContext("session-approval-watcher-regression", projectDir, { hasUI: true }),
				);
				assert.equal(pending.status, "awaiting-approval");
				const pidPath = join(agentDir, "subagent-supervisor", "supervisor.pid");
				assert.equal(existsSync(pidPath), true);

				stopSupervisorForCleanup(agentDir);
				await waitForSupervisorStop(agentDir);
				await new Promise((resolve) => setTimeout(resolve, 500));
				assert.equal(
					existsSync(pidPath),
					false,
					"清理后不得由等待审批任务的后台 watcher 重新启动 Supervisor",
				);
			} finally {
				if (originalBackgroundWait === undefined) delete process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS;
				else process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS = originalBackgroundWait;
			}
		},
	);
});
