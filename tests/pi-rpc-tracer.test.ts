/**
 * Ticket 01 的端到端验收：
 *
 * 通过公开的 Pi extension tool seam 调用 `subagent` -> 真实本地 Supervisor
 * -> OS-local IPC -> 真实 Pi RPC child process（持久 session）-> 确定性本地
 * OpenAI-compatible 测试模型/provider。
 *
 * 测试断言 child 只看到显式只读 Bundle 的工具，ambient extension / skill /
 * 项目上下文都不进入 child；同时结果通过 Result Card 返回，session 落盘。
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
		id: "chatcmpl-tracer",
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

			res.statusCode = 200;
			res.setHeader("content-type", "text/event-stream");
			res.setHeader("cache-control", "no-cache");
			res.setHeader("connection", "keep-alive");

			if (!hasToolResult) {
				// 第一轮：调用只读 Bundle 里的 read，证明 child 真的执行了显式工具。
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

function loadTools(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		on: () => undefined,
	};
	subagent(pi as never);
	return tools;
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

describe("Pi RPC tracer：公开工具 → Supervisor → Pi RPC → 持久 session", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-agent-");
		projectDir = tempDir("subagent-project-");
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

		// Ambient 环境：如果 child 没有显式禁用发现，这些内容会漏进工具或上下文。
		writeFile(
			join(agentDir, "extensions", "ambient.ts"),
			[
				"export default function (pi) {",
				"  pi.registerTool({",
				'    name: "ambient_secret_tool",',
				'    description: "ambient extension tool",',
				"    parameters: { type: 'object', properties: {} },",
				"    async execute() { return { content: [{ type: 'text', text: 'ambient' }], details: {} }; },",
				"  });",
				"}",
			].join("\n"),
		);
		writeFile(
			join(agentDir, "skills", "ambient-skill", "SKILL.md"),
			"---\nname: ambient-skill\ndescription: AMBIENT_SKILL_SENTINEL\n---\nAMBIENT_SKILL_BODY_SENTINEL\n",
		);
		writeFile(join(projectDir, "AGENTS.md"), "AMBIENT_PROJECT_SENTINEL_MUST_NOT_APPEAR\n");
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
		"只读 Role Profile 通过真实 Supervisor 与 Pi RPC 返回最小 Result Card，并只注入显式只读工具",
		{ timeout: 45000 },
		async () => {
			const tools = loadTools();
			const tool = tools.get("subagent");
			assert.ok(tool, "subagent 工具必须已注册");

			const raw = await tool.execute(
				"call-tracer-1",
				{
					action: "run",
					role: "scout",
					task: "Read fixture.txt and report its exact contents.",
				},
				undefined,
				undefined,
				{
					cwd: projectDir,
					model: { provider: "testfixture", id: "tracer-model" },
					thinkingLevel: "off",
					hasUI: false,
				},
			);

			const card = JSON.parse(raw.content[0].text);
			assert.equal(card.status, "completed");
			assert.equal(card.role, "scout");
			assert.ok(card.taskId, "Result Card 必须包含 Task ID");
			assert.ok(card.runId, "Result Card 必须包含 Run ID");
			assert.match(card.result.output, /fixture-alpha-42/);
			assert.equal(card.validation.passed, true);
			assert.ok(Array.isArray(card.validation.evidence) && card.validation.evidence.length > 0);
			assert.deepEqual(card.limitations, []);
			assert.ok(Array.isArray(card.nextActions));
			assert.ok(card.createdAt && card.updatedAt);
			assert.equal(card.model.provider, "testfixture");
			assert.equal(card.model.id, "tracer-model");

			// 真实 Pi RPC child 至少发起了工具调用轮 + 最终回答轮。
			assert.ok(modelFixture.requests.length >= 2, "应观察到真实 Pi child 发出的模型请求");

			// child 只获得显式只读 Bundle 的 allowlist；没有 ambient extension 工具、bash、写工具或 subagent。
			const firstRequest = modelFixture.requests[0];
			const declaredTools = (firstRequest.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean)
				.sort();
			assert.deepEqual(declaredTools, ["find", "grep", "ls", "read"]);

			for (const request of modelFixture.requests) {
				const serialized = JSON.stringify(request.messages ?? []);
				assert.equal(serialized.includes("AMBIENT_PROJECT_SENTINEL_MUST_NOT_APPEAR"), false);
				assert.equal(serialized.includes("AMBIENT_SKILL_SENTINEL"), false);
			}

			// 持久 Pi session 必须落盘在 Supervisor 的 agent-dir storage 中，而不是 ephemeral --no-session。
			assert.ok(card.workspace?.sessionFile, "Result Card 应包含持久 session 引用");
			assert.ok(card.workspace.sessionFile.startsWith(agentDir), "session 应保存在 Pi agent directory 下");
			assert.equal(existsSync(card.workspace.sessionFile), true);
			const sessionContent = readFileSync(card.workspace.sessionFile, "utf-8");
			assert.match(sessionContent, /Read fixture\.txt and report its exact contents\./);
			assert.match(sessionContent, /fixture-alpha-42/);

			// 不污染项目工作区。
			assert.deepEqual(readdirSync(projectDir).sort(), ["AGENTS.md", "fixture.txt"]);
		},
	);
});
