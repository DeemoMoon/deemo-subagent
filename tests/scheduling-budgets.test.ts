/**
 * Ticket 10 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent`，验证真实 Supervisor -> OS-local IPC
 * -> 真实 Pi RPC child process 下的默认调度边界（每 workspace 4 / 每
 * Supervisor 8）、同 workspace FIFO、多 workspace 轮转、suspended 释放名额、
 * 委派深度与子角色工具限制、模型白名单/预算收窄与不可用模型阻断、实际模型
 * 记录，以及可由 Pi agent directory 配置调整的超时/摘要/预算默认值。
 */

import assert from "node:assert/strict";
import {
	chmodSync,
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

function writeFile(filePath: string, content: string, mode?: number): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
	if (mode !== undefined) chmodSync(filePath, mode);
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
		id: "chatcmpl-scheduling",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

const MARKER_RE = /\b((?:GATE|STREAM|LONG|SIMPLE)_[A-Za-z0-9_-]+)\b/;

function markerFor(messages: any[]): string | undefined {
	const serialized = JSON.stringify(messages ?? []);
	return serialized.match(MARKER_RE)?.[1];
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
	activeByMarker: Map<string, number>;
	maxActiveTotal: number;
	maxActiveForMarkers: Map<string, number>;
	released: Set<string>;
	pending: Map<string, Array<() => void>>;
	waitForActive(marker: string, timeoutMs?: number): Promise<void>;
	waitForActiveTotal(count: number, timeoutMs?: number): Promise<void>;
	release(marker: string): void;
	releaseAll(): void;
	requestMarkers(): string[];
	close(): Promise<void>;
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const activeByMarker = new Map<string, number>();
	const released = new Set<string>();
	const pending = new Map<string, Array<() => void>>();
	const maxActiveForMarkers = new Map<string, number>();
	let activeTotal = 0;
	let maxActiveTotal = 0;
	const openResponses = new Set<ServerResponse>();
	const sockets = new Set<any>();

	const bumpMax = (marker: string, count: number) => {
		if (!marker) return;
		const current = maxActiveForMarkers.get(marker) ?? 0;
		if (count > current) maxActiveForMarkers.set(marker, count);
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
			const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
			const marker = markerFor(messages) ?? "__unmarked__";
			const userText = lastUserText(messages);
			const continuation = userText.includes("Continue the paused task");
			requests.push({ ...body, __marker: marker });

			activeTotal++;
			if (activeTotal > maxActiveTotal) maxActiveTotal = activeTotal;
			const nextMarkerActive = (activeByMarker.get(marker) ?? 0) + 1;
			activeByMarker.set(marker, nextMarkerActive);
			bumpMax(marker, nextMarkerActive);
			let decremented = false;
			const decrement = () => {
				if (decremented) return;
				decremented = true;
				activeTotal = Math.max(0, activeTotal - 1);
				const current = activeByMarker.get(marker) ?? 0;
				activeByMarker.set(marker, Math.max(0, current - 1));
			};
			openResponses.add(res);
			res.on("close", () => {
				openResponses.delete(res);
				decrement();
			});

			const sendComplete = (text: string) => {
				if (res.writableEnded || res.destroyed) return;
				if (!res.headersSent) {
					res.statusCode = 200;
					res.setHeader("content-type", "text/event-stream");
					res.setHeader("cache-control", "no-cache");
					res.setHeader("connection", "keep-alive");
					res.write(completionChunk({ role: "assistant", content: "" }, null));
				}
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

			const startOpen = (text: string) => {
				if (res.writableEnded || res.destroyed) return;
				res.statusCode = 200;
				res.setHeader("content-type", "text/event-stream");
				res.setHeader("cache-control", "no-cache");
				res.setHeader("connection", "keep-alive");
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				if (text) res.write(completionChunk({ content: text }, null));
			};

			if (marker.startsWith("STREAM_")) {
				if (continuation && released.has(marker)) {
					sendComplete(`resumed-${marker} fixture-alpha-42`);
					return;
				}
				startOpen(`partial-${marker} `);
				const callbacks = pending.get(marker) ?? [];
				callbacks.push(() => sendComplete(`resumed-${marker} fixture-alpha-42`));
				pending.set(marker, callbacks);
				return;
			}

			if (marker.startsWith("GATE_")) {
				const respond = () => sendComplete(`done-${marker}`);
				if (released.has(marker)) {
					respond();
					return;
				}
				startOpen("");
				const callbacks = pending.get(marker) ?? [];
				callbacks.push(respond);
				pending.set(marker, callbacks);
				return;
			}

			if (marker.startsWith("LONG_")) {
				sendComplete(`LONG_${marker}_` + "X".repeat(400));
				return;
			}

			sendComplete(`done-${marker}`);
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;

	const waitUntil = async (predicate: () => boolean, timeoutMs: number, label: string) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await new Promise((resolve) => setTimeout(resolve, 30));
		}
		throw new Error(
			`Timed out waiting for ${label}; active=${JSON.stringify([...activeByMarker.entries()].filter(([, count]) => count > 0))} requests=${requests.map((request) => request.__marker).join(",")}`,
		);
	};

	return {
		baseUrl,
		requests,
		activeByMarker,
		get maxActiveTotal() {
			return maxActiveTotal;
		},
		maxActiveForMarkers,
		released,
		pending,
		async waitForActive(marker: string, timeoutMs = 15000) {
			await waitUntil(() => (activeByMarker.get(marker) ?? 0) > 0, timeoutMs, `active ${marker}`);
		},
		async waitForActiveTotal(count: number, timeoutMs = 15000) {
			await waitUntil(() => activeTotal >= count, timeoutMs, `${count} active requests`);
		},
		release(marker: string) {
			released.add(marker);
			const callbacks = pending.get(marker) ?? [];
			pending.delete(marker);
			for (const callback of callbacks) callback();
		},
		releaseAll() {
			for (const marker of [...pending.keys()]) this.release(marker);
		},
		requestMarkers() {
			return requests.map((request) => request.__marker);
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
							{
								id: "small-model",
								name: "Small Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
								contextWindow: 100000,
								maxTokens: 4096,
							},
							{
								id: "expensive-model",
								name: "Expensive Model",
								reasoning: false,
								input: ["text"],
								cost: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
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

function writeBundlesConfig(agentDir: string, config: unknown): void {
	writeFile(join(agentDir, "subagent", "bundles.json"), JSON.stringify(config, null, 2));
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

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function requestCountForMarker(requests: any[], marker: string): number {
	return requests.filter((request) => request.__marker === marker).length;
}

function providerExtensionSource(toolNames: string[]): string {
	return [
		"export default function (pi) {",
		...toolNames.flatMap((toolName) => [
			"  pi.registerTool({",
			`    name: ${JSON.stringify(toolName)},`,
			`    label: ${JSON.stringify(toolName)},`,
			"    description: 'Explicit fixture tool for Role Profile allowlist test',",
			"    parameters: { type: 'object', properties: {} },",
			"    async execute() { return { content: [{ type: 'text', text: 'fixture' }], details: {} }; },",
			"  });",
		]),
		"}",
	].join("\n");
}

describe("Ticket 10：调度预算、队列公平性与模型约束", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectA: string;
	let projectB: string;
	let fixtureExtensionPath: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-sched-agent-");
		projectA = tempDir("subagent-sched-project-a-");
		projectB = tempDir("subagent-sched-project-b-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectA, "fixture.txt"), "fixture-alpha-42\n");
		writeFile(join(projectB, "fixture.txt"), "fixture-alpha-42\n");
		fixtureExtensionPath = join(agentDir, "explicit-fixtures", "role-tools-extension.ts");
		writeFile(fixtureExtensionPath, providerExtensionSource(["subagent", "subagent_apply"]));
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"默认限制在真实进程中生效：每 workspace 4、每 Supervisor 8；同 workspace 第 5 个排队并在名额释放后启动",
		{ timeout: 90000 },
		async () => {
			writeConfig(agentDir, {});
			const extension = loadExtension();
			const ctxA = sessionContext("session-default-a", projectA);
			const ctxB = sessionContext("session-default-b", projectB);

			const aTasks: any[] = [];
			for (let i = 1; i <= 5; i++) {
				const marker = `GATE_DEFAULT_A${i}`;
				const card = await callTool(
					extension,
					{ action: "start", role: "scout", task: `${marker} answer directly without tools` },
					ctxA,
				);
				aTasks.push(card);
				if (i <= 4) assert.ok(["running", "queued"].includes(card.status));
			}
			const bTasks: any[] = [];
			for (let i = 1; i <= 4; i++) {
				const marker = `GATE_DEFAULT_B${i}`;
				const card = await callTool(
					extension,
					{ action: "start", role: "scout", task: `${marker} answer directly without tools` },
					ctxB,
				);
				bTasks.push(card);
			}

			await modelFixture.waitForActiveTotal(8, 30000);
			await modelFixture.waitForActive("GATE_DEFAULT_A4", 15000);
			await modelFixture.waitForActive("GATE_DEFAULT_B4", 15000);
			assert.equal(requestCountForMarker(modelFixture.requests, "GATE_DEFAULT_A5"), 0, "第 5 个同 workspace 任务必须排队");
			const queuedA5 = await callTool(extension, { action: "status", taskId: aTasks[4].taskId }, ctxA);
			assert.equal(queuedA5.status, "queued");
			assert.ok(modelFixture.maxActiveTotal <= 8, `Supervisor 并发不能超过 8，实际 ${modelFixture.maxActiveTotal}`);

			modelFixture.release("GATE_DEFAULT_A1");
			const completedA1 = await callTool(
				extension,
				{ action: "await", taskId: aTasks[0].taskId, timeoutMs: 20000 },
				ctxA,
			);
			assert.equal(completedA1.status, "completed");
			await modelFixture.waitForActive("GATE_DEFAULT_A5", 15000);
			const queuedNowRunning = await callTool(extension, { action: "status", taskId: aTasks[4].taskId }, ctxA);
			assert.equal(queuedNowRunning.status, "running");

			for (let i = 2; i <= 5; i++) modelFixture.release(`GATE_DEFAULT_A${i}`);
			for (let i = 1; i <= 4; i++) modelFixture.release(`GATE_DEFAULT_B${i}`);
			const all = [...aTasks, ...bTasks];
			for (const card of all) {
				const ctx = aTasks.includes(card) ? ctxA : ctxB;
				const result = await callTool(extension, { action: "await", taskId: card.taskId, timeoutMs: 30000 }, ctx);
				assert.equal(result.status, "completed");
				assert.match(result.result.output, /done-GATE_DEFAULT_/);
			}
		},
	);

	test(
		"配置可调并发：同 workspace FIFO、多 workspace 轮转，且 suspended 释放 Executor 名额",
		{ timeout: 90000 },
		async () => {
			writeConfig(agentDir, {
				scheduling: { maxRunningPerWorkspace: 1, maxRunningPerSupervisor: 1 },
			});
			const extension = loadExtension();
			const ctxA = sessionContext("session-fair-a", projectA);
			const ctxB = sessionContext("session-fair-b", projectB);

			const registry = await callTool(extension, { action: "providers" }, ctxA);
			assert.equal(registry.config.scheduling.maxRunningPerWorkspace, 1);
			assert.equal(registry.config.scheduling.maxRunningPerSupervisor, 1);

			const streamTask = await callTool(
				extension,
				{ action: "start", role: "scout", task: "STREAM_SUSPEND slot release fixture" },
				ctxA,
			);
			await modelFixture.waitForActive("STREAM_SUSPEND", 15000);
			const queuedAfterSuspend = await callTool(
				extension,
				{ action: "start", role: "scout", task: "GATE_SUSPEND_NEXT queued behind stream" },
				ctxA,
			);
			const statusQueued = await callTool(extension, { action: "status", taskId: queuedAfterSuspend.taskId }, ctxA);
			assert.equal(statusQueued.status, "queued");

			const paused = await callTool(extension, { action: "pause", taskId: streamTask.taskId }, ctxA);
			assert.equal(paused.status, "suspended");
			await modelFixture.waitForActive("GATE_SUSPEND_NEXT", 15000);
			const nextStatus = await callTool(extension, { action: "status", taskId: queuedAfterSuspend.taskId }, ctxA);
			assert.equal(nextStatus.status, "running");
			modelFixture.release("GATE_SUSPEND_NEXT");
			const nextDone = await callTool(
				extension,
				{ action: "await", taskId: queuedAfterSuspend.taskId, timeoutMs: 20000 },
				ctxA,
			);
			assert.equal(nextDone.status, "completed");
			const cancelledStream = await callTool(extension, { action: "cancel", taskId: streamTask.taskId }, ctxA);
			assert.equal(cancelledStream.status, "cancelled");

			// 轮转测试：A1 运行中，A2/A3 与 B1/B2 同时排队；名额释放顺序必须轮转 A -> B -> A -> B -> A。
			const orderTasks = new Map<string, any>();
			const startOrderTask = async (cwd: string, ctx: any, marker: string) => {
				const card = await callTool(
					extension,
					{ action: "start", role: "scout", task: `${marker} answer directly` },
					ctx,
				);
				orderTasks.set(marker, card);
				return card;
			};
			await startOrderTask(projectA, ctxA, "GATE_RR_A1");
			await modelFixture.waitForActive("GATE_RR_A1", 15000);
			await startOrderTask(projectA, ctxA, "GATE_RR_A2");
			await startOrderTask(projectA, ctxA, "GATE_RR_A3");
			await startOrderTask(projectB, ctxB, "GATE_RR_B1");
			await startOrderTask(projectB, ctxB, "GATE_RR_B2");

			const expectedOrder = ["GATE_RR_B1", "GATE_RR_A2", "GATE_RR_B2", "GATE_RR_A3"];
			let previousMarker = "GATE_RR_A1";
			for (const nextMarker of expectedOrder) {
				assert.equal(
					requestCountForMarker(modelFixture.requests, nextMarker),
					0,
					`${nextMarker} 必须等待轮转名额`,
				);
				modelFixture.release(previousMarker);
				await modelFixture.waitForActive(nextMarker, 15000);
				const activeOrder = modelFixture.requestMarkers().filter((marker) => marker.startsWith("GATE_RR_"));
				assert.ok(
					activeOrder.indexOf(nextMarker) >= 0,
					`${nextMarker} 应已启动，实际请求顺序 ${activeOrder.join(",")}`,
				);
				const prevCard = orderTasks.get(previousMarker);
				const ctx = previousMarker.includes("_B") ? ctxB : ctxA;
				const result = await callTool(extension, { action: "await", taskId: prevCard.taskId, timeoutMs: 20000 }, ctx);
				assert.equal(result.status, "completed");
				previousMarker = nextMarker;
			}
			modelFixture.release("GATE_RR_A3");
			const lastCard = orderTasks.get("GATE_RR_A3");
			const lastResult = await callTool(extension, { action: "await", taskId: lastCard.taskId, timeoutMs: 20000 }, ctxA);
			assert.equal(lastResult.status, "completed");
			assert.deepEqual(
				modelFixture.requestMarkers().filter((marker) => marker.startsWith("GATE_RR_")),
				["GATE_RR_A1", "GATE_RR_B1", "GATE_RR_A2", "GATE_RR_B2", "GATE_RR_A3"],
				"不同 workspace 竞争全局名额时应轮转，同 workspace 保持 FIFO",
			);
		},
	);

	test(
		"委派深度默认 1、显式最多 2，且子角色默认不获得 subagent/subagent_apply 工具",
		{ timeout: 60000 },
		async () => {
			writeConfig(agentDir, {});
			const extension = loadExtension();
			const ctx = sessionContext("session-depth", projectA);

			const requestsBeforeDepth = modelFixture.requests.length;
			const depth2Blocked = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SIMPLE_DEPTH_DEFAULT blocked", depth: 2 },
				ctx,
			);
			assert.equal(depth2Blocked.status, "blocked");
			assert.match(depth2Blocked.reason ?? "", /depth/i);
			assert.equal(modelFixture.requests.length, requestsBeforeDepth, "深度超限不得启动 Executor");

			writeConfig(agentDir, { roles: { scout: { maxDelegationDepth: 2 } } });
			const depth2Allowed = await callTool(
				extension,
				{ action: "run", role: "scout", task: "SIMPLE_DEPTH_ALLOWED answer directly", depth: 2 },
				ctx,
			);
			assert.equal(depth2Allowed.status, "completed");

			const depth3Blocked = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SIMPLE_DEPTH_MAX blocked", depth: 3 },
				ctx,
			);
			assert.equal(depth3Blocked.status, "blocked");
			assert.match(depth3Blocked.reason ?? "", /depth/i);

			writeBundlesConfig(agentDir, {
				bundles: [
					{
						name: "code-read",
						providers: [
							{
								id: "fixture-role-tools",
								bundle: "code-read",
								capabilities: ["code-read"],
								sideEffect: "read",
								tools: ["read", "subagent", "subagent_apply"],
								extensions: [fixtureExtensionPath],
								probe: { type: "builtin", tools: ["read", "subagent", "subagent_apply"] },
							},
						],
					},
				],
			});
			writeConfig(agentDir, {});
			const restricted = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					provider: "fixture-role-tools",
					task: "SIMPLE_CHILD_TOOLS default restrictions",
				},
				ctx,
			);
			assert.equal(restricted.status, "completed");
			const restrictedRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_CHILD_TOOLS"),
			);
			assert.ok(restrictedRequest);
			assert.deepEqual(
				(restrictedRequest.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["read"],
				"子角色默认 allowlist 必须移除 subagent 与 subagent_apply",
			);

			writeConfig(agentDir, {
				roles: { scout: { maxDelegationDepth: 2, allowSubagent: true } },
			});
			const allowedDepth1 = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					provider: "fixture-role-tools",
					task: "SIMPLE_CHILD_TOOLS allowed depth 1",
					depth: 1,
				},
				ctx,
			);
			assert.equal(allowedDepth1.status, "completed");
			const allowedRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_CHILD_TOOLS allowed depth 1"),
			);
			assert.deepEqual(
				(allowedRequest.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["read", "subagent"],
				"显式允许且未到最大深度时可保留 subagent，但仍不暴露 subagent_apply",
			);

			const maxDepthRestricted = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					provider: "fixture-role-tools",
					task: "SIMPLE_CHILD_TOOLS restricted at max depth",
					depth: 2,
				},
				ctx,
			);
			assert.equal(maxDepthRestricted.status, "completed");
			const maxDepthRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_CHILD_TOOLS restricted at max depth"),
			);
			assert.deepEqual(
				(maxDepthRequest.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort(),
				["read"],
				"达到最大委派深度后子角色不能再获得 subagent 工具",
			);
		},
	);

	test(
		"模型默认继承父级且只能在 Role Profile 与预算内收窄；不可用模型启动前 blocked 且记录实际模型",
		{ timeout: 60000 },
		async () => {
			writeConfig(agentDir, {});
			writeBundlesConfig(agentDir, {});
			const extension = loadExtension();
			const ctx = sessionContext("session-model", projectA);

			const inherited = await callTool(
				extension,
				{ action: "run", role: "scout", task: "SIMPLE_MODEL_INHERIT answer directly" },
				ctx,
			);
			assert.equal(inherited.status, "completed");
			assert.deepEqual(inherited.model, { provider: "testfixture", id: "tracer-model" });
			const inheritRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_MODEL_INHERIT"),
			);
			assert.equal(inheritRequest.model, "tracer-model");
			assert.ok(
				inherited.validation.evidence.some((line: string) => /model/i.test(line)),
				"Result Card 证据应记录启动前选择与实际模型",
			);

			writeConfig(agentDir, {
				roles: {
					scout: {
						allowedModels: ["testfixture/tracer-model", "testfixture/small-model"],
					},
				},
			});
			const narrowed = await callTool(
				extension,
				{
					action: "run",
					role: "scout",
					task: "SIMPLE_MODEL_NARROW answer directly",
					model: "testfixture/small-model",
				},
				ctx,
			);
			assert.equal(narrowed.status, "completed");
			assert.deepEqual(narrowed.model, { provider: "testfixture", id: "small-model" });
			const narrowedRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_MODEL_NARROW"),
			);
			assert.equal(narrowedRequest.model, "small-model");
			const evidenceText = narrowed.validation.evidence.join("\n");
			assert.match(evidenceText, /small-model/);
			assert.match(evidenceText, /Actual Executor model/i);

			const requestsBeforeDisallowed = modelFixture.requests.length;
			const disallowed = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "SIMPLE_MODEL_DISALLOWED must not run",
					model: "testfixture/expensive-model",
				},
				ctx,
			);
			assert.equal(disallowed.status, "blocked");
			assert.match(disallowed.reason ?? "", /not allowed|Role Profile/i);
			assert.equal(modelFixture.requests.length, requestsBeforeDisallowed);
			assert.equal(existsSync(disallowed.workspace.sessionFile ?? ""), false);

			writeConfig(agentDir, {
				roles: {
					scout: {
						allowedModels: [
							"testfixture/tracer-model",
							"testfixture/expensive-model",
							"testfixture/missing-model",
						],
					},
				},
			});
			const requestsBeforeCost = modelFixture.requests.length;
			const overParentCost = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SIMPLE_MODEL_COST must not run", model: "testfixture/expensive-model" },
				ctx,
			);
			assert.equal(overParentCost.status, "blocked");
			assert.match(overParentCost.reason ?? "", /cost|budget/i);
			assert.equal(modelFixture.requests.length, requestsBeforeCost);

			writeConfig(agentDir, {
				roles: {
					scout: {
						allowedModels: ["testfixture/expensive-model"],
					},
				},
				budget: { maxCost: 5 },
			});
			const overConfiguredBudget = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SIMPLE_MODEL_BUDGET must not run", model: "testfixture/expensive-model" },
				ctx,
			);
			assert.equal(overConfiguredBudget.status, "blocked");
			assert.match(overConfiguredBudget.reason ?? "", /cost|budget/i);

			writeConfig(agentDir, {
				roles: {
					scout: {
						allowedModels: ["testfixture/expensive-model", "testfixture/missing-model"],
					},
				},
				budget: { maxCost: 30 },
			});
			const unavailable = await callTool(
				extension,
				{ action: "start", role: "scout", task: "SIMPLE_MODEL_UNAVAILABLE must not run", model: "testfixture/missing-model" },
				ctx,
			);
			assert.equal(unavailable.status, "blocked");
			assert.match(unavailable.reason ?? "", /not available|registry/i);
			const requestsAfterUnavailable = modelFixture.requests.length;
			assert.equal(
				modelFixture.requests.some((request) => JSON.stringify(request.messages ?? []).includes("SIMPLE_MODEL_UNAVAILABLE")),
				false,
				"不可用模型不得静默回退到父模型",
			);

			const budgetAllowed = await callTool(
				extension,
				{ action: "run", role: "scout", task: "SIMPLE_MODEL_BUDGET_OK answer directly", model: "testfixture/expensive-model" },
				ctx,
			);
			assert.equal(budgetAllowed.status, "completed");
			assert.deepEqual(budgetAllowed.model, { provider: "testfixture", id: "expensive-model" });
			assert.equal(modelFixture.requests.length, requestsAfterUnavailable + 1);
			const budgetRequest = modelFixture.requests.find((request) =>
				JSON.stringify(request.messages ?? []).includes("SIMPLE_MODEL_BUDGET_OK"),
			);
			assert.equal(budgetRequest.model, "expensive-model");

			writeConfig(agentDir, {
				roles: {
					scout: {
						defaultModel: "testfixture/small-model",
						allowedModels: ["testfixture/small-model"],
					},
				},
			});
			const roleDefault = await callTool(
				extension,
				{ action: "run", role: "scout", task: "SIMPLE_MODEL_ROLE_DEFAULT answer directly" },
				ctx,
			);
			assert.equal(roleDefault.status, "completed");
			assert.deepEqual(roleDefault.model, { provider: "testfixture", id: "small-model" });
		},
	);

	test(
		"默认超时、摘要上限与 token 预算可由 Pi agent directory 配置调整",
		{ timeout: 60000 },
		async () => {
			writeBundlesConfig(agentDir, {});
			writeConfig(agentDir, {
				defaults: { timeoutMs: 10000, summaryMaxChars: 64 },
			});
			const extension = loadExtension();
			const ctx = sessionContext("session-defaults", projectA);

			const longCard = await callTool(
				extension,
				{ action: "run", role: "scout", task: "LONG_SUMMARY answer directly" },
				ctx,
			);
			assert.equal(longCard.status, "completed");
			assert.ok(longCard.result.output.length <= 64, `摘要应截断到 64 字符，实际 ${longCard.result.output.length}`);
			assert.ok(
				longCard.limitations.some((line: string) => /truncated/i.test(line)),
				"摘要截断必须记录为明确限制",
			);
			assert.ok(longCard.workspace.sessionFile && existsSync(longCard.workspace.sessionFile));
			const sessionContent = readFileSync(longCard.workspace.sessionFile, "utf-8");
			assert.ok(sessionContent.includes("X".repeat(100)), "完整输出仍保存在持久 session 中");

			writeConfig(agentDir, {
				defaults: { timeoutMs: 10000 },
				budget: { maxTokens: 10 },
			});
			const overTokens = await callTool(
				extension,
				{ action: "run", role: "scout", task: "SIMPLE_BUDGET_TOKEN answer directly" },
				ctx,
			);
			assert.equal(overTokens.status, "blocked");
			assert.match(overTokens.reason ?? "", /token budget/i);
			assert.ok(overTokens.validation.evidence.some((line: string) => /token budget/i.test(line)));

			writeConfig(agentDir, {
				defaults: { timeoutMs: 900 },
			});
			const started = Date.now();
			const timedOut = await callTool(
				extension,
				{ action: "run", role: "scout", task: "STREAM_CONFIG_TIMEOUT answer directly" },
				ctx,
			);
			const elapsed = Date.now() - started;
			assert.equal(timedOut.status, "timed-out");
			assert.match(timedOut.reason ?? "", /timed out/i);
			assert.ok(elapsed >= 800 && elapsed < 15000, `配置的 900ms 默认超时应生效，实际 ${elapsed}ms`);
		},
	);
});
