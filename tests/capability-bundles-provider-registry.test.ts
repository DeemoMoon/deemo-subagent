/**
 * Ticket 03 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent`，验证真实 Supervisor / Pi RPC /
 * 本地 IPC 下的显式 Capability Bundle、Provider Descriptor、Capability
 * Probe、Provider Registry、选择 preflight、具体工具注入与 ambient 资源排除。
 * 测试 Provider 只通过显式用户级 Capability Bundle fixture 注入。
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const originalPath = process.env.PATH;

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFile(filePath: string, content: string, mode?: number): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
	if (mode !== undefined) chmodSync(filePath, mode);
}

function sse(record: unknown): string {
	return `data: ${JSON.stringify(record)}\n\n`;
}

function completionChunk(delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, number>): string {
	return sse({
		id: "chatcmpl-capabilities",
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
			const toolNames: string[] = (body.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean);

			res.statusCode = 200;
			res.setHeader("content-type", "text/event-stream");
			res.setHeader("cache-control", "no-cache");
			res.setHeader("connection", "keep-alive");

			if (!hasToolResult) {
				const dynamicCall = userText.match(/CALL_TOOL:([A-Za-z0-9_]+)/);
				const requestedTool =
					dynamicCall?.[1] ?? (userText.includes("CALL_PROVIDER_TOOL") ? "fixture_provider_tool" : undefined);
				if (requestedTool && toolNames.includes(requestedTool)) {
					res.write(
						completionChunk(
							{
								role: "assistant",
								tool_calls: [
									{
										index: 0,
										id: `call_${requestedTool}`,
										type: "function",
										function: { name: requestedTool, arguments: "" },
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
										function: { arguments: JSON.stringify({ input: "fixture-input" }) },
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
				if (toolNames.includes("read") && userText.includes("READ_FIXTURE")) {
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

				const answer = `No tool needed for ${userText.slice(0, 40)}`;
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: answer }, null));
				res.write(completionChunk({}, "stop", { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }));
				res.write("data: [DONE]\n\n");
				res.end();
				return;
			}

			const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
			const answer = `Tool result: ${toolText}`;
			res.write(completionChunk({ role: "assistant", content: "" }, null));
			res.write(completionChunk({ content: answer }, null));
			res.write(completionChunk({}, "stop", { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 }));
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

async function callTool(params: Record<string, unknown>, ctx: any): Promise<any> {
	const tool = loadTools().get("subagent");
	assert.ok(tool, "subagent 工具必须已注册");
	const raw = await tool.execute(`call-${Math.random().toString(36).slice(2)}`, params, undefined, undefined, ctx);
	return JSON.parse(raw.content[0].text);
}

function ctxFor(cwd: string, sessionId = "session-03"): any {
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

function writeBundlesConfig(agentDir: string, config: unknown): string {
	const file = join(agentDir, "subagent", "bundles.json");
	writeFile(file, JSON.stringify(config, null, 2));
	return file;
}

function providerExtensionSource(toolName: string, sentinel: string): string {
	return [
		"export default function (pi) {",
		"  pi.registerTool({",
		`    name: ${JSON.stringify(toolName)},`,
		`    label: ${JSON.stringify(toolName)},`,
		"    description: 'Deterministic explicit fixture provider tool',",
		"    parameters: { type: 'object', properties: { input: { type: 'string' } } },",
		"    async execute(_toolCallId, params) {",
		`      return { content: [{ type: 'text', text: ${JSON.stringify(sentinel)} + ':' + (params?.input ?? '') }], details: {} };`,
		"    },",
		"  });",
		"}",
	].join("\n");
}

describe("Ticket 03：显式 Capability Bundle 与 Provider Registry", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;
	let fixtureDir: string;
	let extensionPath: string;
	let skillPath: string;
	let resourcePath: string;
	let probePath: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-cap-agent-");
		projectDir = tempDir("subagent-cap-project-");
		fixtureDir = join(agentDir, "explicit-fixtures");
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

		// ambient 资源：不在任何显式 Bundle 中，绝不能进入 Registry/child。
		writeFile(
			join(agentDir, "extensions", "ambient.ts"),
			providerExtensionSource("ambient_secret_tool", "AMBIENT_EXT_SENTINEL"),
		);
		writeFile(
			join(agentDir, "skills", "ambient-skill", "SKILL.md"),
			"---\nname: ambient-skill\ndescription: AMBIENT_SKILL_SENTINEL\n---\nAMBIENT_SKILL_BODY_SENTINEL\n",
		);
		writeFile(join(projectDir, "AGENTS.md"), "AMBIENT_PROJECT_SENTINEL_MUST_NOT_APPEAR\n");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");

		// 显式测试 Provider fixture。
		extensionPath = join(fixtureDir, "fixture-provider-extension.ts");
		skillPath = join(fixtureDir, "explicit-skill", "SKILL.md");
		resourcePath = join(fixtureDir, "explicit-resource.txt");
		probePath = join(fixtureDir, "provider-ready.flag");
		writeFile(extensionPath, providerExtensionSource("fixture_provider_tool", "FIXTURE_PROVIDER_SENTINEL"));
		writeFile(
			skillPath,
			"---\nname: explicit-skill\ndescription: EXPLICIT_SKILL_SENTINEL\n---\nEXPLICIT_SKILL_BODY_SENTINEL\n",
		);
		writeFile(resourcePath, "EXPLICIT_INPUT_RESOURCE_SENTINEL\n");
		writeFile(probePath, "ready\n");

		// PATH 中恰好存在的程序不能被自动当作 Provider。
		const fakeBin = join(agentDir, "ambient-bin");
		writeFile(join(fakeBin, "document_converter"), "#!/bin/sh\nexit 0\n", 0o755);
		process.env.PATH = `${fakeBin}:${originalPath ?? ""}`;
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"providers 列出内置代码/办公逻辑 Bundle、Role Profile 与 Provider Descriptor/Probe，ambient 资源不进入 Registry",
		{ timeout: 45000 },
		async () => {
			const result = await callTool({ action: "providers" }, ctxFor(projectDir));
			assert.ok(Array.isArray(result.bundles));
			assert.ok(Array.isArray(result.providers));
			assert.ok(Array.isArray(result.roles));

			const bundleNames = result.bundles.map((bundle: any) => bundle.name).sort();
			for (const required of ["code-change", "code-read", "local-artifacts", "research"]) {
				assert.ok(bundleNames.includes(required), `缺少内置逻辑 Bundle ${required}`);
			}
			const roleNames = result.roles.map((role: any) => role.name).sort();
			for (const required of ["analyst", "author", "implementer", "planner", "researcher", "reviewer", "scout"]) {
				assert.ok(roleNames.includes(required), `缺少内置 Role Profile ${required}`);
			}

			const codeRead = result.providers.find((provider: any) => provider.id === "builtin-code-read");
			assert.ok(codeRead, "内置 code-read Provider 必须存在");
			assert.equal(codeRead.bundle, "code-read");
			assert.deepEqual([...codeRead.tools].sort(), ["find", "grep", "ls", "read"]);
			assert.equal(codeRead.sideEffect, "read");
			assert.ok(Array.isArray(codeRead.capabilities) && codeRead.capabilities.length > 0);
			assert.ok(Array.isArray(codeRead.qualityConstraints));
			assert.ok(codeRead.validation);
			assert.ok("network" in codeRead);
			assert.ok(Array.isArray(codeRead.credentials));
			assert.ok("cost" in codeRead);
			assert.equal(codeRead.probe.passed, true);
			assert.equal(codeRead.available, true);

			// 没有隐式 local-artifacts Provider；缺失时后续应 blocked。
			assert.equal(
				result.providers.some((provider: any) => provider.bundle === "local-artifacts"),
				false,
			);

			// ambient extension/skill/PATH 程序不进入 Registry。
			const serialized = JSON.stringify(result);
			assert.equal(serialized.includes("ambient_secret_tool"), false);
			assert.equal(serialized.includes("AMBIENT_SKILL_SENTINEL"), false);
			assert.equal(serialized.includes("document_converter"), false);
			assert.equal(result.providers.some((provider: any) => provider.id.includes("ambient")), false);
		},
	);

	test(
		"内置代码/办公 Role Profile 可驱动真实任务；缺失 local-artifacts Provider 在创建 Run 前 blocked",
		{ timeout: 45000 },
		async () => {
			const beforeCount = modelFixture.requests.length;

			const implementer = await callTool(
				{
					action: "run",
					role: "implementer",
					task: "IMPLEMENTER_PLAN only answer without tools",
				},
				ctxFor(projectDir),
			);
			assert.equal(implementer.status, "completed");
			assert.equal(implementer.provider, "builtin-code-change");
			assert.equal(implementer.bundle, "code-change");
			const implementerRequest = modelFixture.requests
				.slice(beforeCount)
				.find((request) => JSON.stringify(request.messages ?? []).includes("IMPLEMENTER_PLAN"));
			assert.ok(implementerRequest);
			assert.deepEqual(
				(implementerRequest.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["edit", "find", "grep", "ls", "read", "write"],
			);

			const researcher = await callTool(
				{
					action: "run",
					role: "researcher",
					task: "RESEARCHER_NOTE only answer without tools",
				},
				ctxFor(projectDir),
			);
			assert.equal(researcher.status, "completed");
			assert.equal(researcher.provider, "builtin-research");
			assert.equal(researcher.bundle, "research");

			const requestsBeforeAuthor = modelFixture.requests.length;
			const author = await callTool(
				{
					action: "run",
					role: "author",
					task: "MISSING_PROVIDER_SHOULD_NOT_RUN",
				},
				ctxFor(projectDir),
			);
			assert.equal(author.status, "blocked");
			assert.match(author.reason ?? "", /No Provider.*local-artifacts|Provider.*local-artifacts/i);
			assert.equal(author.provider, undefined);
			assert.equal(author.bundle, "local-artifacts");
			assert.deepEqual(author.candidates, []);
			assert.equal(author.validation.passed, false);
			assert.equal(
				modelFixture.requests.length,
				requestsBeforeAuthor,
				"缺 Provider 必须在创建 Run/启动 Executor 前 blocked，不得发起模型请求",
			);
		},
	);

	test(
		"显式 Capability Bundle fixture：单候选自动选择、Probe、具体工具/资源注入、无万能 Provider 工具、ambient 排除",
		{ timeout: 45000 },
		async () => {
			writeBundlesConfig(agentDir, {
				bundles: [
					{
						name: "local-artifacts",
						description: "Explicit test local-artifacts fixture bundle",
						sideEffect: "isolated-write",
						capabilities: ["local-artifacts", "document.draft"],
						providers: [
							{
								id: "fixture-local-artifacts",
								description: "Deterministic explicit fixture provider",
								capabilities: ["local-artifacts", "document.draft"],
								qualityConstraints: ["local-only", "deterministic-fixture"],
								validation: { method: "result-validator", checks: ["non-empty-response"] },
								sideEffect: "isolated-write",
								network: "none",
								credentials: [],
								cost: "inherits-parent-model",
								tools: ["read", "fixture_provider_tool"],
								extensions: [extensionPath],
								skills: [skillPath],
								inputResources: [{ type: "file", path: resourcePath }],
								probe: { type: "file", path: probePath },
							},
						],
					},
				],
			});

			const registry = await callTool({ action: "providers", role: "author" }, ctxFor(projectDir));
			const fixtureProvider = registry.providers.find((provider: any) => provider.id === "fixture-local-artifacts");
			assert.ok(fixtureProvider, "显式用户级 Bundle Provider 必须进入 Registry");
			assert.equal(fixtureProvider.bundle, "local-artifacts");
			assert.deepEqual(fixtureProvider.capabilities, ["local-artifacts", "document.draft"]);
			assert.deepEqual(fixtureProvider.qualityConstraints, ["local-only", "deterministic-fixture"]);
			assert.deepEqual(fixtureProvider.validation, { method: "result-validator", checks: ["non-empty-response"] });
			assert.equal(fixtureProvider.sideEffect, "isolated-write");
			assert.equal(fixtureProvider.network, "none");
			assert.deepEqual(fixtureProvider.credentials, []);
			assert.equal(fixtureProvider.cost, "inherits-parent-model");
			assert.equal(fixtureProvider.probe.passed, true);
			assert.equal(fixtureProvider.available, true);
			assert.equal(JSON.stringify(registry).includes("ambient_secret_tool"), false);

			const run = await callTool(
				{
					action: "run",
					role: "author",
					task: "AUTHOR_DRAFT CALL_TOOL:fixture_provider_tool and report result",
				},
				ctxFor(projectDir),
			);
			assert.equal(run.status, "completed");
			assert.equal(run.role, "author");
			assert.equal(run.provider, "fixture-local-artifacts");
			assert.equal(run.bundle, "local-artifacts");
			assert.equal(run.providerSelection.autoSelected, true);
			assert.equal(run.providerView.id, "fixture-local-artifacts");
			assert.equal(run.providerView.descriptor.id, "fixture-local-artifacts");
			assert.equal(run.providerDescriptor, undefined);
			assert.match(run.result.output, /FIXTURE_PROVIDER_SENTINEL:fixture-input/);

			const authorRequests = modelFixture.requests.filter((request) =>
				JSON.stringify(request.messages ?? []).includes("AUTHOR_DRAFT"),
			);
			assert.ok(authorRequests.length >= 2);
			const firstAuthorRequest = authorRequests[0];
			const declaredTools = (firstAuthorRequest.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean)
				.sort();
			assert.deepEqual(
				declaredTools,
				["fixture_provider_tool", "read"],
				"child 只获得选中 Provider 声明的具体 Pi tools",
			);
			assert.equal(declaredTools.includes("ambient_secret_tool"), false);
			assert.equal(declaredTools.some((name: string) => /^provider(_call|_invoke)?$/.test(name)), false);

			const serializedRequests = JSON.stringify(authorRequests.map((request) => request.messages ?? []));
			assert.equal(serializedRequests.includes("AMBIENT_PROJECT_SENTINEL_MUST_NOT_APPEAR"), false);
			assert.equal(serializedRequests.includes("AMBIENT_SKILL_SENTINEL"), false);
			assert.equal(serializedRequests.includes("EXPLICIT_INPUT_RESOURCE_SENTINEL"), true);
			assert.equal(serializedRequests.includes("EXPLICIT_SKILL_SENTINEL") || serializedRequests.includes("explicit-skill"), true);

			// Capability Requirement 由任务显式声明时也只匹配合格 Provider。
			const requirementRun = await callTool(
				{
					action: "run",
					role: "author",
					capability: "document.draft",
					task: "REQUIREMENT_MATCH only answer without tools",
				},
				ctxFor(projectDir),
			);
			assert.equal(requirementRun.status, "completed");
			assert.equal(requirementRun.provider, "fixture-local-artifacts");

			const missingRequirement = await callTool(
				{
					action: "run",
					role: "author",
					capability: "spreadsheet.recalculate",
					task: "MISSING_CAPABILITY must not run",
				},
				ctxFor(projectDir),
			);
			assert.equal(missingRequirement.status, "blocked");
			assert.match(missingRequirement.reason ?? "", /Capability Requirement|spreadsheet\.recalculate/i);
		},
	);

	test(
		"多候选未指定 Provider 时返回候选清单；指定后仅该 Provider 注入；Run 创建后 Provider 固定；Probe 失败阻断",
		{ timeout: 45000 },
		async () => {
			const extA = join(fixtureDir, "provider-a.ts");
			const extB = join(fixtureDir, "provider-b.ts");
			const probeA = join(fixtureDir, "provider-a.flag");
			const probeB = join(fixtureDir, "provider-b.flag");
			writeFile(extA, providerExtensionSource("fixture_tool_a", "FIXTURE_SENTINEL_A"));
			writeFile(extB, providerExtensionSource("fixture_tool_b", "FIXTURE_SENTINEL_B"));
			writeFile(probeA, "ready\n");
			writeFile(probeB, "ready\n");

			const config = {
				providers: [
					{
						id: "fixture-a",
						bundle: "local-artifacts",
						capabilities: ["local-artifacts"],
						sideEffect: "isolated-write",
						tools: ["read", "fixture_tool_a"],
						extensions: [extA],
						probe: { type: "file", path: probeA },
					},
					{
						id: "fixture-b",
						bundle: "local-artifacts",
						capabilities: ["local-artifacts"],
						sideEffect: "isolated-write",
						tools: ["read", "fixture_tool_b"],
						extensions: [extB],
						probe: { type: "file", path: probeB },
					},
				],
			};
			writeBundlesConfig(agentDir, config);

			const registry = await callTool({ action: "providers", role: "author" }, ctxFor(projectDir));
			const availableIds = registry.providers
				.filter((provider: any) => provider.available)
				.map((provider: any) => provider.id)
				.sort();
			assert.deepEqual(availableIds, ["fixture-a", "fixture-b"]);

			const requestsBeforeAmbiguous = modelFixture.requests.length;
			const ambiguous = await callTool(
				{
					action: "start",
					role: "author",
					task: "AMBIGUOUS_SHOULD_NOT_RUN",
				},
				ctxFor(projectDir),
			);
			assert.equal(ambiguous.status, "blocked");
			assert.match(ambiguous.reason ?? "", /Multiple Providers|select one/i);
			assert.deepEqual(
				(ambiguous.candidates ?? []).map((candidate: any) => candidate.id).sort(),
				["fixture-a", "fixture-b"],
			);
			assert.equal(modelFixture.requests.length, requestsBeforeAmbiguous);

			const runA = await callTool(
				{
					action: "run",
					role: "author",
					provider: "fixture-a",
					task: "SELECTED_A CALL_TOOL:fixture_tool_a report result",
				},
				ctxFor(projectDir),
			);
			assert.equal(runA.status, "completed");
			assert.equal(runA.provider, "fixture-a");
			assert.match(runA.result.output, /FIXTURE_SENTINEL_A:fixture-input/);
			const requestA = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SELECTED_A"),
			);
			assert.ok(requestA);
			assert.deepEqual(
				(requestA.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["fixture_tool_a", "read"],
			);

			const runB = await callTool(
				{
					action: "run",
					role: "author",
					provider: "fixture-b",
					task: "SELECTED_B CALL_TOOL:fixture_tool_b report result",
				},
				ctxFor(projectDir),
			);
			assert.equal(runB.status, "completed");
			assert.equal(runB.provider, "fixture-b");
			assert.notEqual(runB.runId, runA.runId);
			assert.match(runB.result.output, /FIXTURE_SENTINEL_B:fixture-input/);
			const requestB = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SELECTED_B"),
			);
			assert.ok(requestB);
			assert.deepEqual(
				(requestB.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["fixture_tool_b", "read"],
			);

			// 修改配置不影响既有 Run 的 Provider 记录；Run 创建后 Provider 固定。
			writeBundlesConfig(agentDir, { ...config, providers: [config.providers[0]] });
			const statusA = await callTool(
				{ action: "status", taskId: runA.taskId, runId: runA.runId },
				ctxFor(projectDir),
			);
			assert.equal(statusA.status, "completed");
			assert.equal(statusA.provider, "fixture-a");
			assert.equal(statusA.providerSelection.providerId, "fixture-a");

			// Probe 失败：不可用 Provider 不作为候选，显式请求也被 blocked。
			rmSync(probeA);
			const requestsBeforeProbeFail = modelFixture.requests.length;
			const probeFailed = await callTool(
				{
					action: "start",
					role: "author",
					provider: "fixture-a",
					task: "PROBE_FAIL_SHOULD_NOT_RUN",
				},
				ctxFor(projectDir),
			);
			assert.equal(probeFailed.status, "blocked");
			assert.match(probeFailed.reason ?? "", /Capability Probe/i);
			assert.equal(modelFixture.requests.length, requestsBeforeProbeFail);

			const registryAfterProbeFail = await callTool({ action: "providers", role: "author" }, ctxFor(projectDir));
			const providerA = registryAfterProbeFail.providers.find((provider: any) => provider.id === "fixture-a");
			assert.equal(providerA.available, false);
			assert.equal(providerA.probe.passed, false);
			assert.ok(providerA.probe.evidence.some((line: string) => /missing/i.test(line)));
		},
	);
});
