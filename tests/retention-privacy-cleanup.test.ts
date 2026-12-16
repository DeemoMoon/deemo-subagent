/**
 * Ticket 12 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` / `subagent_apply`，验证真实
 * Supervisor、Pi RPC 与真实文件系统上的 Task Scope 存储权限、14 天保留期、
 * pin、仅保留状态与最终摘要模式、自动清理，以及显式 cleanup 的 Approval
 * Policy 与交付目标边界。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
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
const originalRetentionDays = process.env.PI_SUBAGENT_RETENTION_DAYS;
const originalRetentionMs = process.env.PI_SUBAGENT_RETENTION_MS;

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
		id: "chatcmpl-retention",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

const TASK_MARKERS = [
	"PRIVACY_BASIC",
	"RETENTION_NORMAL",
	"RETENTION_PINNED",
	"RETENTION_YOUNG",
	"SUMMARY_ONLY_RUN",
	"SUMMARY_ONLY_ACTION",
	"OFFICE_DELIVER_AUTO",
	"OFFICE_DELIVER",
	"IMPLEMENTER_EDIT",
	"REVIEW_APPROVE",
];

const OFFICE_ARTIFACTS: Record<string, { file: string; content: string }> = {
	OFFICE_DELIVER: { file: "retention-report.md", content: "retention delivered content v1\n" },
	OFFICE_DELIVER_AUTO: { file: "retention-report-auto.md", content: "retention delivered content v1\n" },
};

interface ModelFixture {
	baseUrl: string;
	requests: any[];
	close(): Promise<void>;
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
			const userText = messages
				.filter((message) => message.role === "user")
				.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
				.join("\n");
			const toolNames: string[] = (body.tools ?? [])
				.map((entry: any) => entry?.function?.name ?? entry?.name)
				.filter(Boolean);
			const marker = TASK_MARKERS.find((name) => userText.includes(name));

			res.statusCode = 200;
			res.setHeader("content-type", "text/event-stream");
			res.setHeader("cache-control", "no-cache");
			res.setHeader("connection", "keep-alive");

			const sendText = (text: string) => {
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: text }, null));
				res.write(
					completionChunk({}, "stop", {
						prompt_tokens: 30,
						completion_tokens: 8,
						total_tokens: 38,
					}),
				);
				res.write("data: [DONE]\n\n");
				res.end();
			};

			const callTool = (name: string, args: Record<string, unknown>) => {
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

			if (marker && OFFICE_ARTIFACTS[marker]) {
				const spec = OFFICE_ARTIFACTS[marker];
				if (!hasToolResult) {
					if (!toolNames.includes("fixture_office_tool")) {
						sendText(`${marker} tool unavailable`);
						return;
					}
					callTool("fixture_office_tool", { name: spec.file, content: spec.content });
					return;
				}
				sendText(`${marker} complete claim: ${String(toolMessages[toolMessages.length - 1]?.content ?? "")}`);
				return;
			}

			if (userText.includes("REVIEW_APPROVE") || userText.includes("REVIEW_TARGET_COMMIT")) {
				if (!hasToolResult) {
					const fileMatch = userText.match(/REVIEW_FILE:([^\s]+)/);
					const file = fileMatch?.[1] ?? "feature.txt";
					if (toolNames.includes("read")) {
						callTool("read", { path: file });
						return;
					}
					sendText("REVIEW: REJECTED\nread tool unavailable");
					return;
				}
				sendText("REVIEW: APPROVED\nScope verified against candidate commit.");
				return;
			}

			if (marker === "IMPLEMENTER_EDIT") {
				if (!hasToolResult) {
					if (!toolNames.includes("write")) {
						sendText("write tool unavailable");
						return;
					}
					callTool("write", { path: "feature.txt", content: "retention-implemented-v1\n" });
					return;
				}
				sendText("Implemented requested change for retention integration boundary.");
				return;
			}

			if (hasToolResult) {
				const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
				sendText(`${marker ?? "TASK"}-tool-result:${toolText}`);
				return;
			}
			sendText(`${marker ?? "TASK"}-complete fixture-alpha-42`);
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

function writeConfig(agentDir: string, config: unknown): void {
	writeFile(join(agentDir, "subagent", "config.json"), JSON.stringify(config, null, 2));
}

function stateRoot(agentDir: string): string {
	return join(agentDir, "subagent-supervisor");
}

function findTaskDir(agentDir: string, taskId: string): string | undefined {
	const scopesDir = join(stateRoot(agentDir), "scopes");
	if (!existsSync(scopesDir)) return undefined;
	for (const scope of readdirSync(scopesDir)) {
		const candidate = join(scopesDir, scope, "tasks", taskId);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function walkPrivateTree(root: string, violations: string[]): void {
	if (!existsSync(root)) return;
	const stat = lstatSync(root);
	if (stat.isSymbolicLink()) return;
	const rel = root;
	if (stat.isDirectory()) {
		if ((stat.mode & 0o077) !== 0) violations.push(`${rel} dir mode=${(stat.mode & 0o777).toString(8)}`);
		for (const entry of readdirSync(root)) walkPrivateTree(join(root, entry), violations);
	} else if (stat.isFile()) {
		if ((stat.mode & 0o077) !== 0) violations.push(`${rel} file mode=${(stat.mode & 0o777).toString(8)}`);
	}
}

function newRepo(prefix: string): { dir: string; baseBranch: string; baseCommit: string } {
	const dir = tempDir(prefix);
	git(dir, ["init", "-q", "-b", "main"]);
	writeFile(join(dir, "fixture.txt"), "fixture-alpha-42\n");
	git(dir, ["add", "."]);
	git(dir, ["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-q", "-m", "base fixture"]);
	return { dir, baseBranch: "main", baseCommit: git(dir, ["rev-parse", "HEAD"]) };
}

function git(cwd: string, args: string[]): string {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") {
			delete env[key];
		}
	}
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env }).trim();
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

describe("Ticket 12：保留期、隐私、清理与摘要模式", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		delete process.env.PI_SUBAGENT_RETENTION_DAYS;
		delete process.env.PI_SUBAGENT_RETENTION_MS;
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-retention-agent-");
		projectDir = tempDir("subagent-retention-project-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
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
				"    description: 'Deterministic staged office artifact writer',",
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
				"      return { content: [{ type: 'text', text: 'fixture-office-wrote:' + name }], details: {} };",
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
							description: "Explicit office artifact fixture bundle",
							sideEffect: "isolated-write",
							capabilities: ["local-artifacts"],
							providers: [
								{
									id: "fixture-office-artifacts",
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
		if (originalRetentionDays === undefined) delete process.env.PI_SUBAGENT_RETENTION_DAYS;
		else process.env.PI_SUBAGENT_RETENTION_DAYS = originalRetentionDays;
		if (originalRetentionMs === undefined) delete process.env.PI_SUBAGENT_RETENTION_MS;
		else process.env.PI_SUBAGENT_RETENTION_MS = originalRetentionMs;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"Task Scope 存储位于 Pi agent directory 且任务目录/日志/session 仅当前 OS 用户可访问；默认保留期为 14 天",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-privacy-basic", projectDir);
			const providers = await callTool(extension, "subagent", { action: "providers" }, ctx);
			assert.equal(providers.config?.retention?.retentionDays ?? providers.config?.retention?.days, 14);

			const card = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "PRIVACY_BASIC read fixture and report" },
				ctx,
			);
			assert.equal(card.status, "completed");
			assert.ok(card.taskId && card.runId);
			assert.ok(card.workspace.sessionFile);
			assert.ok(card.workspace.sessionFile.startsWith(agentDir), "session 必须在 Pi agent directory 下");
			assert.equal(existsSync(card.workspace.sessionFile), true);

			const taskDir = findTaskDir(agentDir, card.taskId);
			assert.ok(taskDir, "Supervisor 应按 Task Scope 持久化任务目录");
			assert.ok(taskDir.startsWith(agentDir), "任务目录应在 Pi agent directory 下，而不是项目工作区");
			assert.equal(taskDir.startsWith(projectDir), false);
			const runDir = join(taskDir, "run");
			assert.equal(existsSync(runDir), true);
			const logs = readdirSync(runDir).filter((name) => name.endsWith(".log"));
			assert.ok(logs.length > 0, "应保留详细日志文件");
			for (const name of logs) {
				const logPath = join(runDir, name);
				assert.equal(existsSync(logPath), true);
				assert.equal(lstatSync(logPath).mode & 0o077, 0, `日志 ${name} 不应让其他 OS 用户访问`);
			}
			assert.equal(lstatSync(runDir).mode & 0o077, 0, "Run 目录不应让其他 OS 用户访问");
			assert.equal(lstatSync(taskDir).mode & 0o077, 0, "任务目录不应让其他 OS 用户访问");
			const violations: string[] = [];
			walkPrivateTree(stateRoot(agentDir), violations);
			assert.deepEqual(violations, [], `Supervisor 存储不得对同机其他用户开放: ${violations.join("; ")}`);
			assert.ok(
				card.retention?.retentionDays === 14 || card.retention?.days === 14,
				"Result Card 应记录默认 14 天保留策略",
			);
			assert.equal(card.pinned, false);
			assert.equal(card.summaryOnly, false);
		},
	);

	test(
		"14 天保留期可配置；过期自动清理删除日志/session/Run Workspace 但保留状态摘要，pin 保护任务不被自动清理",
		{ timeout: 60000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-retention-control", projectDir);
			const normal = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "RETENTION_NORMAL answer directly" },
				ctx,
			);
			const pinned = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "RETENTION_PINNED answer directly", pin: true },
				ctx,
			);
			const young = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "RETENTION_YOUNG answer directly" },
				ctx,
			);
			assert.equal(normal.status, "completed");
			assert.equal(pinned.status, "completed");
			assert.equal(pinned.pinned, true);
			assert.equal(young.status, "completed");

			const normalTaskDir = findTaskDir(agentDir, normal.taskId)!;
			const pinnedTaskDir = findTaskDir(agentDir, pinned.taskId)!;
			const youngTaskDir = findTaskDir(agentDir, young.taskId)!;
			const normalRunDir = join(normalTaskDir, "run");
			const pinnedRunDir = join(pinnedTaskDir, "run");
			const youngRunDir = join(youngTaskDir, "run");
			assert.equal(existsSync(normal.workspace.sessionFile), true);
			assert.equal(existsSync(pinned.workspace.sessionFile), true);
			assert.equal(existsSync(young.workspace.sessionFile), true);

			ageTaskRecord(agentDir, normal.taskId, 15);
			ageTaskRecord(agentDir, pinned.taskId, 20);
			ageTaskRecord(agentDir, young.taskId, 13);

			// Retention sweeps are event-driven on mutating actions, not reads.
			await callTool(extension, "subagent", { action: "start", role: "scout", task: "" }, ctx);
			const cleaned = await callTool(extension, "subagent", { action: "status", taskId: normal.taskId }, ctx);
			assert.equal(cleaned.status, "completed");
			assert.match(cleaned.result.output, /RETENTION_NORMAL-complete/);
			assert.equal(cleaned.cleanup?.status, "completed");
			assert.equal(cleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(normalRunDir), false, "过期任务的日志/session/Run Workspace 应被自动删除");
			assert.equal(normal.workspace.sessionFile ? existsSync(normal.workspace.sessionFile) : false, false);
			assert.equal(existsSync(join(normalTaskDir, "task.json")), true, "任务状态与最终摘要应保留");
			assert.ok(cleaned.audit.some((entry: any) => entry.action === "retention-cleanup"));

			const stillPinned = await callTool(extension, "subagent", { action: "status", taskId: pinned.taskId }, ctx);
			assert.equal(stillPinned.pinned, true);
			assert.equal(existsSync(pinnedRunDir), true, "pin 的过期任务不能被自动清理");
			assert.equal(existsSync(stillPinned.workspace.sessionFile), true);

			const stillYoung = await callTool(extension, "subagent", { action: "status", taskId: young.taskId }, ctx);
			assert.equal(existsSync(youngRunDir), true, "未超过 14 天的任务应保留详细日志");

			// 取消 pin 后，过期任务在下一次清理时被处理。
			const unpinned = await callTool(
				extension,
				"subagent",
				{ action: "pin", taskId: pinned.taskId, pin: false },
				sessionContext("session-retention-unpin", projectDir),
			);
			assert.equal(unpinned.pinned, false);
			const pinnedCleaned = await callTool(
				extension,
				"subagent",
				{ action: "status", taskId: pinned.taskId },
				sessionContext("session-retention-unpin-check", projectDir),
			);
			assert.equal(pinnedCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(pinnedRunDir), false);
			assert.match(pinnedCleaned.result.output, /RETENTION_PINNED-complete/);

			// 保留期可由 Pi agent directory 配置调整；配置缩短后原 13 天任务也过期。
			writeConfig(agentDir, { retention: { days: 2 } });
			const providers = await callTool(extension, "subagent", { action: "providers" }, ctx);
			assert.equal(providers.config?.retention?.retentionDays ?? providers.config?.retention?.days, 2);
			await callTool(extension, "subagent", { action: "start", role: "scout", task: "" }, ctx);
			const youngCleaned = await callTool(extension, "subagent", { action: "status", taskId: young.taskId }, ctx);
			assert.equal(youngCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(youngRunDir), false);
			assert.match(youngCleaned.result.output, /RETENTION_YOUNG-complete/);
			writeConfig(agentDir, {});
		},
	);

	test(
		"仅保留状态与最终摘要模式：run 时选择或完成后显式切换都会删除日志/session/Run Workspace 与详细输入，但保留状态和最终摘要",
		{ timeout: 60000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-summary-only-run", projectDir);
			const summaryRun = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "SUMMARY_ONLY_RUN answer directly", summaryOnly: true },
				ctx,
			);
			assert.equal(summaryRun.status, "completed");
			assert.equal(summaryRun.summaryOnly, true);
			assert.match(summaryRun.result.output, /SUMMARY_ONLY_RUN-complete/);
			assert.equal(summaryRun.workspace.sessionFile ? existsSync(summaryRun.workspace.sessionFile) : false, false, "summary-only 应移除 session");
			const summaryTaskDir = findTaskDir(agentDir, summaryRun.taskId)!;
			assert.equal(existsSync(join(summaryTaskDir, "run")), false, "summary-only 应移除日志与 Run Workspace");
			assert.equal(existsSync(join(summaryTaskDir, "task.json")), true);
			assert.equal(summaryRun.cleanup?.trigger, "summary-only");
			assert.equal(summaryRun.cleanup?.mode, "summary-only");
			const summaryRecord = JSON.parse(readFileSync(join(summaryTaskDir, "task.json"), "utf-8"));
			assert.equal(summaryRecord.input?.task, undefined, "summary-only 不应保留详细任务输入");
			assert.equal(summaryRecord.input?.taskRedacted, true);
			assert.equal(summaryRecord.card?.summaryOnly, true);
			assert.match(summaryRecord.card?.result?.output, /SUMMARY_ONLY_RUN-complete/);
			assert.equal(JSON.stringify(summaryRecord).includes("answer directly"), false, "详细任务输入不应继续留存");

			const afterSummary = await callTool(
				extension,
				"subagent",
				{ action: "status", taskId: summaryRun.taskId },
				sessionContext("session-summary-only-status", projectDir),
			);
			assert.equal(afterSummary.status, "completed");
			assert.equal(afterSummary.summaryOnly, true);
			assert.match(afterSummary.result.output, /SUMMARY_ONLY_RUN-complete/);

			const normal = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "SUMMARY_ONLY_ACTION answer directly" },
				sessionContext("session-summary-only-action-run", projectDir),
			);
			assert.equal(normal.status, "completed");
			assert.equal(existsSync(normal.workspace.sessionFile), true);
			const normalTaskDir = findTaskDir(agentDir, normal.taskId)!;
			assert.equal(existsSync(join(normalTaskDir, "run")), true);

			const converted = await callTool(
				extension,
				"subagent",
				{ action: "summary-only", taskId: normal.taskId },
				sessionContext("session-summary-only-action", projectDir),
			);
			assert.equal(converted.status, "completed");
			assert.equal(converted.summaryOnly, true);
			assert.match(converted.result.output, /SUMMARY_ONLY_ACTION-complete/);
			assert.equal(converted.cleanup?.trigger, "summary-only");
			assert.equal(existsSync(normal.workspace.sessionFile), false);
			assert.equal(existsSync(join(normalTaskDir, "run")), false);
			assert.equal(existsSync(join(normalTaskDir, "task.json")), true);
		},
	);

	test(
		"cleanup 受 Approval Policy 保护：未确认不执行；确认后删除日志/session/Run Workspace/Staged Artifact，但保留已 Promotion 的目标文件；自动清理同样不触碰交付目标",
		{ timeout: 90000 },
		async () => {
			const target = join(projectDir, "retention-report.md");
			const original = "original target before promotion\n";
			writeFile(target, original);
			const extension = loadExtension();
			const run = await callTool(
				extension,
				"subagent",
				{
					action: "run",
					role: "author",
					task: "OFFICE_DELIVER draft retention report",
					target,
					resultContract: {
						target,
						format: "markdown",
						parseable: true,
						invariants: ["contains:retention delivered content v1"],
					},
				},
				sessionContext("session-office-retention-run", projectDir),
			);
			assert.equal(run.status, "completed");
			const stagedPath = run.resultContract?.artifact?.path;
			assert.ok(stagedPath && existsSync(stagedPath));
			const promoted = await callTool(
				extension,
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				sessionContext("session-office-retention-promote", projectDir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(promoted.status, "completed");
			assert.equal(promoted.promotion?.status, "completed");
			assert.equal(readFileSync(target, "utf-8"), "retention delivered content v1\n");
			const taskDir = findTaskDir(agentDir, run.taskId)!;
			const runDir = join(taskDir, "run");
			const sessionFile = run.workspace.sessionFile;
			assert.equal(existsSync(sessionFile), true);
			assert.equal(existsSync(runDir), true);

			const pending = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: run.taskId, runId: run.runId },
				sessionContext("session-office-retention-cleanup-no-ui", projectDir, { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.approval?.action, "cleanup");
			assert.equal(existsSync(runDir), true, "无 UI 确认时 cleanup 不得删除任何内容");
			assert.equal(existsSync(sessionFile), true);
			assert.equal(existsSync(stagedPath), true);
			assert.equal(readFileSync(target, "utf-8"), "retention delivered content v1\n");

			const confirmed = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: run.taskId, runId: run.runId },
				sessionContext("session-office-retention-cleanup-confirm", projectDir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(confirmed.status, "completed");
			assert.equal(confirmed.cleanup?.status, "completed");
			assert.equal(existsSync(runDir), false, "确认后应删除日志/session/Run Workspace/Staged Artifact");
			assert.equal(existsSync(sessionFile), false);
			assert.equal(existsSync(stagedPath), false);
			assert.equal(existsSync(join(taskDir, "task.json")), true);
			assert.equal(existsSync(target), true, "cleanup 不得删除已 Promotion 的目标文件");
			assert.equal(readFileSync(target, "utf-8"), "retention delivered content v1\n");
			assert.ok(confirmed.cleanup?.kept?.includes(target), "cleanup 应记录交付目标被保留");

			// 自动保留期清理同样只删除任务存储，不触碰 Promotion 目标文件。
			const target2 = join(projectDir, "retention-report-auto.md");
			const run2 = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "OFFICE_DELIVER_AUTO draft auto retention report",
					target: target2,
					resultContract: { target: target2, format: "markdown", parseable: true },
				},
				sessionContext("session-office-retention-auto-run", projectDir),
			);
			assert.equal(run2.status, "completed");
			const promoted2 = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: run2.taskId, runId: run2.runId },
				sessionContext("session-office-retention-auto-promote", projectDir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(promoted2.promotion?.status, "completed");
			assert.equal(readFileSync(target2, "utf-8"), "retention delivered content v1\n");
			ageTaskRecord(agentDir, run2.taskId, 15);
			await callTool(loadExtension(), "subagent", { action: "start", role: "scout", task: "" }, sessionContext("session-office-retention-auto-sweep", projectDir));
			const autoCleaned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: run2.taskId },
				sessionContext("session-office-retention-auto-status", projectDir),
			);
			assert.equal(autoCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(run2.workspace.sessionFile ? existsSync(run2.workspace.sessionFile) : false, false);
			assert.equal(existsSync(join(findTaskDir(agentDir, run2.taskId)!, "run")), false);
			assert.equal(existsSync(target2), true, "自动清理不得删除已 Promotion 的目标文件");
			assert.equal(readFileSync(target2, "utf-8"), "retention delivered content v1\n");
		},
	);

	test(
		"代码 Run Workspace 清理/自动清理只删除 worktree/session/日志，不删除已 Integration 的目标分支与目标文件",
		{ timeout: 120000 },
		async () => {
			const repo = newRepo("subagent-retention-git-");
			const implementer = await callTool(
				loadExtension(),
				"subagent",
				{ action: "run", role: "implementer", task: "IMPLEMENTER_EDIT modify feature.txt for retention boundary" },
				sessionContext("session-git-retention-implementer", repo.dir),
			);
			assert.equal(implementer.status, "completed");
			assert.equal(existsSync(implementer.workspace.worktree), true);
			const review = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "review",
					taskId: implementer.taskId,
					runId: implementer.runId,
					task: "REVIEW_APPROVE review retention candidate",
				},
				sessionContext("session-git-retention-review", repo.dir),
			);
			assert.equal(review.status, "completed");
			const reviewed = review.reviewedCommit ?? review.result?.reviewedCommit;
			assert.ok(reviewed?.sha);
			const integrated = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId, target: repo.baseBranch },
				sessionContext("session-git-retention-integrate", repo.dir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(integrated.status, "completed");
			assert.equal(integrated.integration?.status, "completed");
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha);
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), "retention-implemented-v1");
			assert.equal(existsSync(implementer.workspace.worktree), true);
			assert.equal(existsSync(review.workspace.worktree), true);

			const implementerDir = findTaskDir(agentDir, implementer.taskId)!;
			const reviewDir = findTaskDir(agentDir, review.taskId)!;
			ageTaskRecord(agentDir, implementer.taskId, 15);
			await callTool(loadExtension(), "subagent", { action: "start", role: "scout", task: "" }, sessionContext("session-git-retention-auto-sweep", repo.dir));
			const autoCleaned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: implementer.taskId },
				sessionContext("session-git-retention-auto", repo.dir),
			);
			assert.equal(autoCleaned.cleanup?.trigger, "automatic-retention");
			assert.equal(existsSync(implementer.workspace.worktree), false);
			assert.equal(existsSync(implementer.workspace.sessionFile), false);
			assert.equal(existsSync(join(implementerDir, "workspace")), false);
			assert.equal(existsSync(join(implementerDir, "run")), false);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha, "自动清理不得回退 Integration 目标");
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), "retention-implemented-v1");
			assert.equal(git(repo.dir, ["status", "--porcelain"]), "");

			const pending = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: review.taskId, runId: review.runId },
				sessionContext("session-git-retention-cleanup-no-ui", repo.dir, { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(existsSync(review.workspace.worktree), true, "未确认 cleanup 不得删除 Run Workspace");
			const confirmed = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: review.taskId, runId: review.runId },
				sessionContext("session-git-retention-cleanup-confirm", repo.dir, {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(confirmed.cleanup?.status, "completed");
			assert.equal(existsSync(review.workspace.worktree), false);
			assert.equal(existsSync(review.workspace.sessionFile), false);
			assert.equal(existsSync(join(reviewDir, "workspace")), false);
			assert.equal(existsSync(join(reviewDir, "run")), false);
			assert.equal(git(repo.dir, ["branch", "--list", review.workspace.branch]).trim(), "", "cleanup 应移除任务自己的 worktree 分支");
			assert.equal(git(repo.dir, ["branch", "--list", repo.baseBranch]).trim().length > 0, true);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewed.sha, "cleanup 不得删除或回退已 Integration 目标");
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), "retention-implemented-v1");
			assert.equal(git(repo.dir, ["status", "--porcelain"]), "");
		},
	);
});
