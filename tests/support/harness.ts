/**
 * Shared deterministic test harness for the public Pi tool seam.
 *
 * Keeps model/provider fixtures, extension loading, session contexts and
 * Supervisor cleanup in one place so integration tests assert public behavior
 * instead of duplicating infrastructure.
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import subagent from "../../extensions/subagent/index.ts";

export interface RegisteredTool {
	name: string;
	description: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<any>;
	renderCall: (args: Record<string, unknown>, theme: any, context: unknown) => any;
	renderResult: (result: unknown, options: { expanded: boolean }, theme: any, context: unknown) => any;
}

export interface LoadedExtension {
	tools: Map<string, RegisteredTool>;
	sendMessageCalls: () => number;
	appendEntryCalls: () => number;
}

export interface SessionContextOptions {
	hasUI?: boolean;
	confirm?: (title: string, message: string) => boolean | Promise<boolean>;
	onConfirm?: (title: string, message: string) => void;
	onNotify?: (message: string, type?: string) => void;
	model?: { provider: string; id: string };
	thinkingLevel?: string;
}

export interface TempTracker {
	dir(prefix: string): string;
	cleanup(): void;
}

export function createTempTracker(): TempTracker {
	const dirs: string[] = [];
	return {
		dir(prefix: string) {
			const created = mkdtempSync(join(tmpdir(), prefix));
			dirs.push(created);
			return created;
		},
		cleanup() {
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function writeFile(filePath: string, content: string, mode?: number): void {
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, content);
	if (mode !== undefined) chmodSync(filePath, mode);
}

export function sse(record: unknown): string {
	return `data: ${JSON.stringify(record)}\n\n`;
}

export function completionChunk(
	delta: Record<string, unknown>,
	finishReason: string | null,
	usage?: Record<string, number>,
): string {
	return sse({
		id: "chatcmpl-harness",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

export interface ModelFixture {
	baseUrl: string;
	requests: any[];
	close(): Promise<void>;
}

export type ModelResponder = (
	body: any,
	helpers: {
		writeText: (text: string, delayMs?: number) => void;
		callTool: (name: string, args: Record<string, unknown>) => void;
		res: ServerResponse;
	},
) => void;

export async function startModelFixture(responder?: ModelResponder): Promise<ModelFixture> {
	const requests: any[] = [];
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
			const writeText = (text: string, delayMs = 0) => {
				const write = () => {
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
				if (delayMs > 0) setTimeout(write, delayMs);
				else write();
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
			openResponses.add(res);
			res.on("close", () => openResponses.delete(res));
			if (responder) {
				responder(body, { writeText, callTool, res });
				return;
			}
			const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
			const toolMessages = messages.filter((message) => message.role === "tool");
			const userText = messages
				.filter((message) => message.role === "user")
				.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
				.join("\n");
			const answer = toolMessages.length > 0 ? `Tool result: ${String(toolMessages[toolMessages.length - 1]?.content ?? "")}` : `completed:${userText.slice(0, 40)}`;
			writeText(answer);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		requests,
		close: () =>
			new Promise<void>((resolve, reject) => {
				for (const res of openResponses) res.destroy();
				for (const socket of sockets) socket.destroy();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

export function writeModelsConfig(agentDir: string, baseUrl: string): void {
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

export function providerExtensionSource(toolName: string, sentinel: string): string {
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

export function loadExtension(): LoadedExtension {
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

export function sessionContext(sessionId: string, cwd: string, options: SessionContextOptions = {}): any {
	const ui: Record<string, unknown> = {
		notify: (message: string, type?: string) => {
			options.onNotify?.(message, type);
		},
	};
	if (options.confirm) {
		ui.confirm = async (title: string, message: string) => {
			options.onConfirm?.(title, message);
			return options.confirm!(title, message);
		};
	}
	return {
		cwd,
		model: options.model ?? { provider: "testfixture", id: "tracer-model" },
		thinkingLevel: options.thinkingLevel ?? "off",
		hasUI: options.hasUI ?? false,
		ui,
		sessionManager: {
			getSessionId: () => sessionId,
			getSessionFile: () => join(cwd, ".pi", "sessions", `${sessionId}.jsonl`),
			getCwd: () => cwd,
		},
	};
}

export async function callTool(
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

export function stopSupervisorForCleanup(agentDir: string): void {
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

export async function waitForSupervisorStop(agentDir: string): Promise<void> {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && existsSync(pidFile)) {
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
}

export async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error(`Timed out waiting for ${label}`);
}
