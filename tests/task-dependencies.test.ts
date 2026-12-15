/**
 * Ticket 09 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent`，验证真实 Supervisor / Pi RPC /
 * 本地 IPC 下的 dependsOn 依赖门、结构化 Result Card/result/artifact/commit
 * 引用、上游失败/取消/验证不成立时阻断下游、不泄漏上游 stdout/日志/隐藏历史，
 * 以及显式引用可跨父 Pi 会话读取和使用。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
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

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFile(filePath: string, content: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
}

function gitEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of [
		"GIT_DIR",
		"GIT_WORK_TREE",
		"GIT_INDEX_FILE",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
		"GIT_COMMON_DIR",
		"GIT_PREFIX",
	]) {
		delete env[key];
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
		id: "chatcmpl-deps",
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

function firstUserText(body: any): string {
	const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
	const users = messages.filter((message) => message.role === "user");
	const last = users[users.length - 1];
	if (!last) return "";
	return typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "");
}

function allMessagesMatch(body: any, marker: string): boolean {
	return JSON.stringify(body.messages ?? []).includes(marker);
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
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
			const toolMessages = messages.filter((message) => message.role === "tool");
			const hasToolResult = toolMessages.length > 0;
			const userText = firstUserText(body);
			const toolNames: string[] = (body.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean);

			const sendComplete = (text: string, delayMs = 0) => {
				const write = () => {
					if (res.writableEnded || res.destroyed) return;
					res.statusCode = 200;
					res.setHeader("content-type", "text/event-stream");
					res.setHeader("cache-control", "no-cache");
					res.setHeader("connection", "keep-alive");
					res.write(completionChunk({ role: "assistant", content: "" }, null));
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
			};

			if (userText.includes("CHAIN_UPSTREAM")) {
				if (!hasToolResult && toolNames.includes("fixture_artifact_tool")) {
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
										id: "call_fixture_artifact_tool",
										type: "function",
										function: { name: "fixture_artifact_tool", arguments: "" },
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
										function: { arguments: JSON.stringify({ name: "artifact.txt" }) },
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
				sendComplete("UPSTREAM_FULL_STDOUT_SECRET_MARKER upstream-complete");
				return;
			}

			if (userText.includes("CHAIN_DOWNSTREAM")) {
				sendComplete("downstream-complete");
				return;
			}

			if (userText.includes("FAIL_UPSTREAM")) {
				res.statusCode = 400;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ error: { message: "fixture upstream failure" } }));
				return;
			}

			if (userText.includes("EMPTY_UPSTREAM")) {
				sendComplete("");
				return;
			}

			if (userText.includes("SLOW_UPSTREAM")) {
				sendComplete("slow-upstream-complete", 700);
				return;
			}

			if (userText.includes("CANCEL_UPSTREAM")) {
				startPartial("partial-cancel-upstream ");
				return;
			}

			if (userText.includes("RETRY_UPSTREAM")) {
				sendComplete("retry-upstream-complete");
				return;
			}

			sendComplete("completed-ok");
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
			new Promise<void>((resolve, reject) => {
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

async function callTool(extension: LoadedExtension, params: Record<string, unknown>, ctx: any): Promise<any> {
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

function providerExtensionSource(): string {
	return [
		'import * as fs from "node:fs";',
		'import * as path from "node:path";',
		'import { execFileSync } from "node:child_process";',
		"function gitEnv() {",
		"  const env = { ...process.env };",
		'  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[key];',
		"  return env;",
		"}",
		"export default function (pi) {",
		"  pi.registerTool({",
		'    name: "fixture_artifact_tool",',
		'    label: "fixture_artifact_tool",',
		'    description: "Create a deterministic artifact and commit it",',
		"    parameters: { type: 'object', properties: { name: { type: 'string' } } },",
		"    async execute(_toolCallId, params) {",
		"      const cwd = process.cwd();",
		"      const name = params?.name || 'artifact.txt';",
		"      const target = path.join(cwd, name);",
		"      const env = gitEnv();",
		"      fs.writeFileSync(target, 'ARTIFACT_CONTENT_SENTINEL_42\\n');",
		'      execFileSync("git", ["-C", cwd, "add", name], { env });',
		'      execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture artifact commit"], { stdio: "ignore", env });',
		"      return { content: [{ type: 'text', text: 'fixture-artifact-created' }], details: {} };",
		"    },",
		"  });",
		"}",
	].join("\n");
}

function writeBundlesConfig(agentDir: string, extensionPath: string): void {
	writeFile(
		join(agentDir, "subagent", "bundles.json"),
		JSON.stringify(
			{
				bundles: [
					{
						name: "code-change",
						description: "Explicit test code-change provider for dependency fixtures",
						sideEffect: "isolated-write",
						capabilities: ["code-change"],
						providers: [
							{
								id: "fixture-dependency-artifacts",
								capabilities: ["code-change"],
								sideEffect: "isolated-write",
								tools: ["read", "fixture_artifact_tool"],
								extensions: [extensionPath],
								probe: { type: "builtin", tools: ["read", "fixture_artifact_tool"] },
							},
						],
					},
				],
			},
			null,
			2,
		),
	);
}

function requestCountForMarker(requests: any[], marker: string): number {
	return requests.filter((request) => allMessagesMatch(request, marker)).length;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

describe("Ticket 09：任务依赖与结构化结果引用", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-deps-agent-");
		projectDir = tempDir("subagent-deps-project-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		execFileSync("git", ["init", "-q", projectDir], { encoding: "utf-8", env: gitEnv() });
		git(projectDir, ["config", "user.name", "Fixture"]);
		git(projectDir, ["config", "user.email", "fixture@example.test"]);
		git(projectDir, ["add", "fixture.txt"]);
		git(projectDir, ["commit", "-q", "-m", "initial fixture"]);

		const extensionPath = join(agentDir, "explicit-fixtures", "dependency-provider.ts");
		writeFile(extensionPath, providerExtensionSource());
		writeBundlesConfig(agentDir, extensionPath);
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"成功链：上游产出稳定 artifact/commit 引用，下游显式引用后运行且不接收上游完整 stdout/隐藏历史",
		{ timeout: 60000 },
		async () => {
			const sessionA = loadExtension();
			const ctxA = sessionContext("session-dep-A", projectDir);
			const upstream = await callTool(
				sessionA,
				{
					action: "run",
					role: "implementer",
					provider: "fixture-dependency-artifacts",
					task: "CHAIN_UPSTREAM produce the artifact and commit",
				},
				ctxA,
			);
			assert.equal(upstream.status, "completed");
			assert.equal(upstream.validation.passed, true);
			assert.ok(Array.isArray(upstream.artifacts) && upstream.artifacts.length === 1, "Result Card 应包含 artifact 引用");
			assert.ok(Array.isArray(upstream.commits) && upstream.commits.length === 1, "Result Card 应包含 commit 引用");
			assert.ok(Array.isArray(upstream.result.artifacts) && upstream.result.artifacts.length === 1);
			assert.ok(Array.isArray(upstream.result.commits) && upstream.result.commits.length === 1);

			const artifact = upstream.artifacts[0];
			const commit = upstream.commits[0];
			assert.ok(artifact.ref, "artifact 引用必须有稳定 ref");
			assert.ok(artifact.path && existsSync(artifact.path), "artifact 引用必须指向真实产物");
			assert.equal(artifact.path, join(upstream.workspace.cwd, "artifact.txt"));
			assert.notEqual(artifact.path, join(projectDir, "artifact.txt"));
			assert.match(String(artifact.digest), /^sha256:[a-f0-9]{64}$/);
			assert.ok(commit.ref, "commit 引用必须有稳定 ref");
			assert.equal(commit.sha, upstream.result.candidateCommit.sha);
			assert.equal(git(projectDir, ["show", `${commit.sha}:artifact.txt`]).trim(), "ARTIFACT_CONTENT_SENTINEL_42");
			assert.ok(upstream.result.references.includes(artifact.ref));
			assert.ok(upstream.result.references.includes(commit.ref));

			// 跨父 Pi 会话可重复读取稳定引用。
			const sessionB = loadExtension();
			const ctxB = sessionContext("session-dep-B", projectDir);
			const upstreamFromB = await callTool(
				sessionB,
				{ action: "status", taskId: upstream.taskId },
				ctxB,
			);
			assert.equal(upstreamFromB.artifacts[0].ref, artifact.ref);
			assert.equal(upstreamFromB.artifacts[0].digest, artifact.digest);
			assert.equal(upstreamFromB.commits[0].ref, commit.ref);
			assert.equal(upstreamFromB.commits[0].sha, commit.sha);

			// 上游产出了 artifact/commit 时，下游必须显式引用，不能暗含共享。
			const beforeMissing = requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM");
			const missing = await callTool(
				sessionB,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM missing explicit references",
					dependsOn: [upstream.taskId],
				},
				ctxB,
			);
			assert.equal(missing.status, "blocked");
			assert.match(missing.reason ?? "", /explicit|reference|artifact|commit/i);
			assert.equal(missing.validation.passed, false);
			assert.equal(
				requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"),
				beforeMissing,
				"缺少显式引用时下游不得启动 Executor",
			);

			const bogus = await callTool(
				sessionB,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM bogus reference",
					dependsOn: [upstream.taskId],
					references: ["artifact:not-from-upstream"],
				},
				ctxB,
			);
			assert.equal(bogus.status, "blocked");
			assert.equal(requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"), beforeMissing);

			const requestStart = modelFixture.requests.length;
			const downstream = await callTool(
				sessionB,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM consume explicit references",
					dependsOn: [upstream.taskId],
					references: [artifact.ref, commit.ref],
				},
				ctxB,
			);
			assert.equal(downstream.status, "completed");
			assert.equal(downstream.validation.passed, true);
			assert.ok(Array.isArray(downstream.dependencies) && downstream.dependencies.length === 1);
			assert.equal(downstream.dependencies[0].taskId, upstream.taskId);
			assert.equal(downstream.dependencies[0].runId, upstream.runId);
			assert.deepEqual(downstream.dependencies[0].validation.evidence, upstream.validation.evidence);
			assert.ok(downstream.dependencies[0].artifacts.some((entry: any) => entry.ref === artifact.ref));
			assert.ok(downstream.dependencies[0].commits.some((entry: any) => entry.ref === commit.ref));
			assert.equal(
				JSON.stringify(downstream).includes("UPSTREAM_FULL_STDOUT_SECRET_MARKER"),
				false,
				"下游 Result Card 不应包含上游完整 stdout",
			);

			const downstreamRequests = modelFixture.requests.slice(requestStart);
			assert.ok(downstreamRequests.length > 0, "下游应发起真实模型请求");
			const serialized = JSON.stringify(downstreamRequests);
			assert.equal(
				serialized.includes("UPSTREAM_FULL_STDOUT_SECRET_MARKER"),
				false,
				"下游模型上下文不得泄漏上游完整 stdout 或隐藏历史",
			);
			assert.ok(serialized.includes(upstream.taskId), "下游应收到上游 Task ID");
			assert.ok(serialized.includes(artifact.ref), "下游应收到显式 artifact 引用");
			assert.ok(serialized.includes(commit.ref), "下游应收到显式 commit 引用");
			assert.ok(
				serialized.includes("Pi RPC child completed after agent_settled"),
				"下游应收到上游验证证据",
			);
			assert.equal(
				serialized.includes("ARTIFACT_CONTENT_SENTINEL_42"),
				false,
				"下游不会自动读取/注入上游产物内容",
			);

			// 下游 Result Card 也可跨父会话读取。
			const downstreamFromA = await callTool(
				sessionA,
				{ action: "status", taskId: downstream.taskId },
				ctxA,
			);
			assert.equal(downstreamFromA.taskId, downstream.taskId);
			assert.equal(downstreamFromA.dependencies[0].taskId, upstream.taskId);
			assert.ok(downstreamFromA.dependencies[0].artifacts.some((entry: any) => entry.ref === artifact.ref));
		},
	);

	test(
		"上游失败、取消或验证不成立时不启动下游；重做创建新 Task Run 后可成功",
		{ timeout: 60000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-dep-failure", projectDir);

			const failedUpstream = await callTool(
				extension,
				{ action: "run", role: "scout", task: "FAIL_UPSTREAM must fail" },
				ctx,
			);
			assert.equal(failedUpstream.status, "failed");

			const beforeFailedDownstream = requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM");
			const blockedByFailed = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM blocked by failed upstream",
					dependsOn: [failedUpstream.taskId],
				},
				ctx,
			);
			assert.equal(blockedByFailed.status, "blocked");
			assert.match(blockedByFailed.reason ?? "", /failed|succeed|dependency|upstream/i);
			assert.equal(
				requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"),
				beforeFailedDownstream,
			);

			const emptyUpstream = await callTool(
				extension,
				{ action: "run", role: "scout", task: "EMPTY_UPSTREAM missing result" },
				ctx,
			);
			assert.equal(emptyUpstream.status, "blocked");
			assert.equal(emptyUpstream.validation.passed, false);

			const blockedByValidation = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM blocked by validation",
					dependsOn: [emptyUpstream.taskId],
				},
				ctx,
			);
			assert.equal(blockedByValidation.status, "blocked");
			assert.equal(
				requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"),
				beforeFailedDownstream,
				"上游验证不成立时下游不得启动",
			);

			const cancelledUpstream = await callTool(
				extension,
				{ action: "start", role: "scout", task: "CANCEL_UPSTREAM wait forever" },
				ctx,
			);
			await waitFor(
				() => requestCountForMarker(modelFixture.requests, "CANCEL_UPSTREAM") > 0,
				15000,
				"cancel upstream model request",
			);
			const cancelled = await callTool(
				extension,
				{ action: "cancel", taskId: cancelledUpstream.taskId },
				ctx,
			);
			assert.equal(cancelled.status, "cancelled");

			const blockedByCancel = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM blocked by cancel",
					dependsOn: [cancelledUpstream.taskId],
				},
				ctx,
			);
			assert.equal(blockedByCancel.status, "blocked");
			assert.equal(requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"), beforeFailedDownstream);

			// 重做：新的上游 Task Run + 新的下游 Task Run，旧失败仍保留为 blocked。
			const redoUpstream = await callTool(
				extension,
				{ action: "run", role: "scout", task: "RETRY_UPSTREAM redo" },
				ctx,
			);
			assert.equal(redoUpstream.status, "completed");
			const redoDownstream = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					task: "CHAIN_DOWNSTREAM redo downstream",
					dependsOn: [redoUpstream.taskId],
				},
				ctx,
			);
			assert.equal(redoDownstream.status, "completed");
			assert.equal(redoDownstream.dependencies[0].taskId, redoUpstream.taskId);

			const previous = await callTool(
				extension,
				{ action: "status", taskId: blockedByFailed.taskId },
				ctx,
			);
			assert.equal(previous.status, "blocked");
		},
	);

	test(
		"依赖未满足时下游保持 queued 不启动，上游成功后自动放行；上游被取消则下游 blocked",
		{ timeout: 60000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-dep-queue", projectDir);

			const slow = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SLOW_UPSTREAM delayed result" },
				ctx,
			);
			assert.ok(["running", "queued"].includes(slow.status));
			await waitFor(
				() => requestCountForMarker(modelFixture.requests, "SLOW_UPSTREAM") > 0,
				15000,
				"slow upstream model request",
			);

			const beforeDownstream = requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM");
			const queued = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "CHAIN_DOWNSTREAM waits for slow upstream",
					dependsOn: [slow.taskId],
				},
				ctx,
			);
			assert.equal(queued.status, "queued");
			assert.equal(
				requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"),
				beforeDownstream,
				"依赖未满足时下游不得启动 Executor",
			);

			const completed = await callTool(
				extension,
				{ action: "await", taskId: queued.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(completed.status, "completed");
			assert.equal(completed.dependencies[0].taskId, slow.taskId);
			assert.ok(completed.dependencies[0].validation.passed);
			assert.ok(requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM") > beforeDownstream);

			const cancelUpstream = await callTool(
				extension,
				{ action: "start", role: "scout", task: "CANCEL_UPSTREAM queued dependent" },
				ctx,
			);
			await waitFor(
				() => requestCountForMarker(modelFixture.requests, "CANCEL_UPSTREAM") > 0,
				15000,
				"cancel upstream request",
			);
			const waitingDownstream = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "CHAIN_DOWNSTREAM will be blocked when upstream cancelled",
					dependsOn: [cancelUpstream.taskId],
				},
				ctx,
			);
			assert.equal(waitingDownstream.status, "queued");

			const beforeCancelBlocked = requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM");
			await callTool(extension, { action: "cancel", taskId: cancelUpstream.taskId }, ctx);
			const blocked = await callTool(
				extension,
				{ action: "await", taskId: waitingDownstream.taskId, timeoutMs: 10000 },
				ctx,
			);
			assert.equal(blocked.status, "blocked");
			assert.match(blocked.reason ?? "", /cancel|dependency|upstream|succeed/i);
			assert.equal(
				requestCountForMarker(modelFixture.requests, "CHAIN_DOWNSTREAM"),
				beforeCancelBlocked,
			);
		},
	);
});
