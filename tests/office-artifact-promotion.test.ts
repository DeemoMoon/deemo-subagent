/**
 * Ticket 06 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` 与 `subagent_apply`，验证真实
 * Supervisor / Pi RPC / 持久 session 下的办公产物路径：
 * - author/analyst 只在独立 staged artifact directory 中生成候选产物，用户目标在 Promotion 前不变
 * - 任务开始时记录目标与输入 Base State；Result Validator 独立检查存在性、摘要、可解析性与声明的不变量
 * - subagent_apply promote 经过 Approval Policy / 单次 Approval Token 与 Base State 漂移检查后交付
 * - 目标漂移时 blocked 并展示当前差异，重新确认后才能覆盖
 * - 关键验证失败为 blocked；非关键限制明确记录后才允许 complete-with-limitations
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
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
		id: "chatcmpl-office",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

const ARTIFACT_MARKERS: Record<
	string,
	{ file: string; content: string } | "missing"
> = {
	AUTHOR_DELIVER: { file: "report.md", content: "new report v1\n" },
	AUTHOR_DRIFT: { file: "drift.md", content: "candidate drift\n" },
	AUTHOR_INVALID_JSON: { file: "data.json", content: "{invalid json\n" },
	AUTHOR_MISSING: "missing",
	AUTHOR_PDF: { file: "scan.pdf", content: "%PDF-1.4 scanned image without text\n" },
	AUTHOR_INVARIANT_FAIL: { file: "invariant.txt", content: "missing required phrase\n" },
	ANALYST_MEMO: { file: "analysis.md", content: "analysis result v1\n" },
	AUTHOR_LIMITED_INVARIANT: { file: "limited.txt", content: "draft without optional marker\n" },
	AUTHOR_FORBIDDEN_LIMITATION: { file: "forbidden.txt", content: "draft without optional marker\n" },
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
			const marker = Object.keys(ARTIFACT_MARKERS).find((name) => userText.includes(name));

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

			if (marker) {
				const spec = ARTIFACT_MARKERS[marker];
				if (spec !== "missing" && !hasToolResult) {
					if (!toolNames.includes("fixture_office_tool")) {
						sendText(`${marker} tool unavailable`);
						return;
					}
					callTool("fixture_office_tool", { name: spec.file, content: spec.content });
					return;
				}
				if (hasToolResult) {
					const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
					sendText(`${marker} complete claim: ${toolText}`);
					return;
				}
				sendText(`${marker} complete claim without producing a file`);
				return;
			}

			sendText("office-default-complete");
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

function assertNoApprovalToken(value: unknown, label: string): void {
	const serialized = JSON.stringify(value);
	assert.equal(/\btoken\b/i.test(serialized), false, `${label} 不得暴露 Approval Token`);
	assert.equal(/approvalToken/i.test(serialized), false, `${label} 不得暴露 approvalToken`);
}

describe("Ticket 06：办公 Staged Artifact、Promotion 与 Result Validator", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-office-agent-");
		projectDir = tempDir("subagent-office-project-");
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
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"author 在独立 staged artifact directory 生成产物并记录 Base State；promote 经 Approval Token 交付且不改其他目标",
		{ timeout: 60000 },
		async () => {
			const target = join(projectDir, "report.md");
			const originalContent = "original target report\n";
			writeFile(target, originalContent);

			const extension = loadExtension();
			const runCtx = sessionContext("session-office-author", projectDir);
			const run = await callTool(
				extension,
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_DELIVER draft the report in the staged workspace",
					target,
					resultContract: {
						target,
						format: "markdown",
						parseable: true,
						invariants: ["contains:new report v1"],
					},
				},
				runCtx,
			);

			assert.equal(run.status, "completed");
			assert.equal(run.role, "author");
			assert.equal(run.workspace.isolation, "staged-artifact-directory");
			assert.notEqual(run.workspace.cwd, projectDir);
			assert.ok(run.workspace.cwd.startsWith(agentDir), "staged artifact directory 应位于 Supervisor-owned storage 下");
			assert.equal(run.workspace.target, target);
			assert.equal(run.workspace.baseState.kind, "office-artifact");
			assert.equal(run.workspace.baseState.target, target);
			assert.equal(run.workspace.baseState.exists, true);
			assert.equal(run.workspace.baseState.digest, `sha256:${sha256(originalContent)}`);
			assert.equal(run.workspace.baseState.size, Buffer.byteLength(originalContent));
			assert.ok(
				Array.isArray(run.workspace.baseState.inputResources),
				"Base State 应记录输入来源摘要",
			);

			// Result Validator 独立检查产物，child 自报完成不是证据。
			assert.equal(run.validation.passed, true);
			assert.match(run.validation.validator, /office-artifact|result-validator/i);
			assert.ok(run.validation.evidence.some((line: string) => /exists|staged artifact/i.test(line)));
			assert.ok(run.validation.evidence.some((line: string) => /sha256|digest/i.test(line)));
			assert.ok(run.validation.evidence.some((line: string) => /parse|markdown|utf-8/i.test(line)));
			assert.ok(run.validation.evidence.some((line: string) => /invariant|contains/i.test(line)));

			const staged = run.resultContract?.artifact;
			assert.ok(staged, "Result Card 应记录独立验证后的 Staged Artifact");
			assert.equal(staged.path, join(run.workspace.cwd, "report.md"));
			assert.equal(staged.digest, `sha256:${sha256("new report v1\n")}`);
			assert.equal(run.resultContract.target, target);
			assert.ok(Array.isArray(run.resultContract.operations));
			assert.ok(run.artifacts.some((artifact: any) => artifact.path === staged.path));
			assert.equal(readFileSync(target, "utf-8"), originalContent, "Promotion 前用户目标不得被改写");

			// 无 UI：只进入 awaiting-approval，不写目标，不暴露 Approval Token。
			const noUi = loadExtension();
			const pending = await callTool(
				noUi,
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				sessionContext("session-office-promote-no-ui", projectDir),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.sideEffect, "controlled-delivery");
			assert.equal(pending.approval?.status, "pending");
			assert.equal(pending.approval?.action, "promote");
			assert.equal(pending.approval?.target, target);
			assert.match(pending.approval?.summary ?? "", /promote|artifact/i);
			assert.match(pending.approval?.impact ?? "", /overwrite|replace|target/i);
			assertNoApprovalToken(pending, "promote pending");
			assert.equal(readFileSync(target, "utf-8"), originalContent, "无 UI 确认时 promote 不得执行");

			const observed = await callTool(
				loadExtension(),
				"subagent",
				{ action: "status", taskId: run.taskId },
				sessionContext("session-office-observer", projectDir),
			);
			assert.equal(observed.status, "awaiting-approval");
			assert.equal(observed.approval?.requestId, pending.approval.requestId);

			// 活跃 UI 确认：Supervisor 内部生成并立即消费单次 Token，原子写入目标。
			const confirmCalls: Array<{ title: string; message: string }> = [];
			const confirmCtx = sessionContext("session-office-promote-confirm", projectDir, {
				hasUI: true,
				onConfirm: (title, message) => confirmCalls.push({ title, message }),
				confirm: () => true,
			});
			const promoted = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				confirmCtx,
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].title, /controlled-delivery|promote/i);
			assert.match(confirmCalls[0].message, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
			assert.match(confirmCalls[0].message, /Summary:/i);
			assert.match(confirmCalls[0].message, /Impact:/i);
			assert.match(confirmCalls[0].message, /sha256|digest/i);
			assert.equal(promoted.status, "completed");
			assert.equal(promoted.taskId, run.taskId);
			assert.equal(promoted.runId, run.runId);
			assert.equal(promoted.promotion?.status, "completed");
			assert.equal(promoted.promotion?.target, target);
			assert.equal(promoted.promotion?.driftOverridden, false);
			assert.equal(promoted.promotion?.stagedArtifact?.digest, `sha256:${sha256("new report v1\n")}`);
			assert.equal(promoted.promotion?.promotedTargetState?.digest, `sha256:${sha256("new report v1\n")}`);
			assert.equal(promoted.approval?.status, "approved");
			assert.equal(promoted.approval?.consumed, true);
			assertNoApprovalToken(promoted, "promote completed");
			assert.equal(readFileSync(target, "utf-8"), "new report v1\n");
			assert.equal(existsSync(staged.path), true, "Promotion 后仍保留 Supervisor-owned Staged Artifact");
			assert.ok(
				promoted.audit.some(
					(entry: any) =>
						entry.sessionId === "session-office-promote-confirm" && /promote|approval/i.test(entry.action),
				),
			);

			// 旧审批不可重放：再次 promote 必须重新进入审批/漂移门，不会复用旧确认。
			const replay = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				sessionContext("session-office-replay", projectDir, { hasUI: false }),
			);
			assert.notEqual(replay.status, "completed");
			assert.equal(readFileSync(target, "utf-8"), "new report v1\n");
		},
	);

	test(
		"目标漂移时 promote blocked 并展示当前差异，重新确认后才允许覆盖",
		{ timeout: 60000 },
		async () => {
			const target = join(projectDir, "drift.md");
			const baseContent = "base drift target\n";
			writeFile(target, baseContent);

			const run = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_DRIFT produce drift candidate",
					target,
					resultContract: { target, format: "markdown", invariants: ["contains:candidate drift"] },
				},
				sessionContext("session-drift-run", projectDir),
			);
			assert.equal(run.status, "completed");
			assert.equal(readFileSync(target, "utf-8"), baseContent);

			const userContent = "user changed target after task began\n";
			writeFile(target, userContent);

			// 第一次 promote：目标已变化 -> blocked，展示当前差异，不执行写入。
			const drift = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				sessionContext("session-drift-blocked", projectDir),
			);
			assert.equal(drift.status, "blocked");
			assert.match(drift.reason ?? "", /drift|changed|Base State/i);
			assert.equal(drift.promotion?.status, "blocked");
			assert.equal(drift.promotion?.target, target);
			assert.equal(drift.promotion?.currentTargetState?.digest, `sha256:${sha256(userContent)}`);
			assert.ok(
				typeof drift.promotion?.diff === "string" && drift.promotion.diff.includes("user changed target"),
				"目标漂移 Result Card 应展示当前差异",
			);
			assert.equal(readFileSync(target, "utf-8"), userContent, "漂移阻断不得覆盖当前目标");

			// 第二次 promote：针对当前目标内容重新确认，UI 摘要包含漂移差异。
			const confirmCalls: Array<{ title: string; message: string }> = [];
			const reconfirmed = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: run.taskId, runId: run.runId },
				sessionContext("session-drift-reconfirm", projectDir, {
					hasUI: true,
					onConfirm: (title, message) => confirmCalls.push({ title, message }),
					confirm: () => true,
				}),
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].message, /drift|changed|Base State/i);
			assert.match(confirmCalls[0].message, /user changed target/);
			assert.equal(reconfirmed.status, "completed");
			assert.equal(reconfirmed.promotion?.status, "completed");
			assert.equal(reconfirmed.promotion?.driftOverridden, true);
			assert.equal(reconfirmed.promotion?.previousTargetState?.digest, `sha256:${sha256(userContent)}`);
			assert.equal(reconfirmed.promotion?.promotedTargetState?.digest, `sha256:${sha256("candidate drift\n")}`);
			assert.equal(readFileSync(target, "utf-8"), "candidate drift\n");
		},
	);

	test(
		"关键验证失败为 blocked（即使 child 自报完成）；非关键限制形成 complete-with-limitations；限制违反任务要求则 blocked",
		{ timeout: 90000 },
		async () => {
			// 1) 不可解析 JSON：关键失败 -> blocked，目标不被创建，promote 被拒绝。
			const jsonTarget = join(projectDir, "data.json");
			const invalidJson = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_INVALID_JSON write invalid JSON and claim complete",
					target: jsonTarget,
					resultContract: { target: jsonTarget, format: "json", parseable: true },
				},
				sessionContext("session-invalid-json", projectDir),
			);
			assert.equal(invalidJson.status, "blocked");
			assert.equal(invalidJson.validation.passed, false);
			assert.match(invalidJson.reason ?? "", /Result Validator|parse|json/i);
			assert.equal(existsSync(jsonTarget), false);
			const promoteInvalid = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: invalidJson.taskId, runId: invalidJson.runId },
				sessionContext("session-invalid-json-promote", projectDir, { hasUI: true, confirm: () => true }),
			);
			assert.equal(promoteInvalid.status, "blocked");
			assert.equal(existsSync(jsonTarget), false, "关键验证失败不得被 promote");

			// 2) 缺少产物：即使 child 自报完成也必须 blocked。
			const missingTarget = join(projectDir, "missing.md");
			const missing = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_MISSING claim completion without writing a file",
					target: missingTarget,
					resultContract: { target: missingTarget, format: "markdown" },
				},
				sessionContext("session-missing-artifact", projectDir),
			);
			assert.equal(missing.status, "blocked");
			assert.equal(missing.validation.passed, false);
			assert.match(missing.reason ?? "", /missing|not found|exist|staged artifact/i);

			// 3) 声明的关键不变量失败 -> blocked。
			const invariantTarget = join(projectDir, "invariant.txt");
			const invariantFailed = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_INVARIANT_FAIL omit the required phrase",
					target: invariantTarget,
					resultContract: {
						target: invariantTarget,
						format: "text",
						invariants: ["contains:REQUIRED_PHRASE"],
					},
				},
				sessionContext("session-invariant-fail", projectDir),
			);
			assert.equal(invariantFailed.status, "blocked");
			assert.match(invariantFailed.reason ?? "", /invariant|REQUIRED_PHRASE|validator/i);

			// 4) 不可独立解析的办公格式（扫描/格式限制）-> 非关键限制 -> complete-with-limitations。
			const pdfTarget = join(projectDir, "scan.pdf");
			const limitedPdf = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "analyst",
					task: "AUTHOR_PDF provide a scanned PDF artifact for analysis",
					target: pdfTarget,
					resultContract: { target: pdfTarget },
				},
				sessionContext("session-pdf-limitation", projectDir),
			);
			assert.equal(limitedPdf.status, "complete-with-limitations");
			assert.equal(limitedPdf.role, "analyst");
			assert.equal(limitedPdf.workspace.isolation, "staged-artifact-directory");
			assert.equal(limitedPdf.validation.passed, true);
			assert.ok(
				limitedPdf.limitations.some((line: string) => /pdf|parse|format|fidelity|unverified/i.test(line)),
				"非关键限制必须明确记录",
			);
			assert.equal(existsSync(pdfTarget), false, "Promotion 前目标不存在");
			const promotedLimited = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "promote", taskId: limitedPdf.taskId, runId: limitedPdf.runId },
				sessionContext("session-pdf-promote", projectDir, { hasUI: true, confirm: () => true }),
			);
			assert.equal(promotedLimited.status, "complete-with-limitations");
			assert.equal(promotedLimited.promotion?.status, "completed");
			assert.equal(readFileSync(pdfTarget, "utf-8"), "%PDF-1.4 scanned image without text\n");

			// 5) 任务要求更严格（要求可解析）时，无法独立解析 PDF -> blocked。
			const strictTarget = join(projectDir, "strict.pdf");
			const strictPdf = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "analyst",
					task: "AUTHOR_PDF produce PDF that task requires parseable",
					target: strictTarget,
					resultContract: {
						target: strictTarget,
						parseable: true,
						invariants: ["parseable"],
					},
				},
				sessionContext("session-pdf-strict", projectDir),
			);
			assert.equal(strictPdf.status, "blocked");
			assert.match(strictPdf.reason ?? "", /parse|pdf|invariant|validator/i);

			// 6) 非关键不变量失败 -> complete-with-limitations；若任务明确禁止限制 -> blocked。
			const limitedTarget = join(projectDir, "limited.txt");
			const limitedInvariant = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_LIMITED_INVARIANT finish with a non-critical limitation",
					target: limitedTarget,
					resultContract: {
						target: limitedTarget,
						invariants: [{ type: "contains", value: "OPTIONAL_MARKER", critical: false }],
					},
				},
				sessionContext("session-noncritical", projectDir),
			);
			assert.equal(limitedInvariant.status, "complete-with-limitations");
			assert.equal(limitedInvariant.validation.passed, true);
			assert.ok(
				limitedInvariant.limitations.some((line: string) => /OPTIONAL_MARKER|invariant/i.test(line)),
			);

			const forbiddenTarget = join(projectDir, "forbidden.txt");
			const forbiddenLimitation = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "author",
					task: "AUTHOR_FORBIDDEN_LIMITATION limitation violates strict no-limitations requirement",
					target: forbiddenTarget,
					resultContract: {
						target: forbiddenTarget,
						invariants: [{ type: "contains", value: "OPTIONAL_MARKER", critical: false }],
						requireNoLimitations: true,
					},
				},
				sessionContext("session-forbidden-limitation", projectDir),
			);
			assert.equal(forbiddenLimitation.status, "blocked");
			assert.match(forbiddenLimitation.reason ?? "", /limitation|requirement/i);
			assert.equal(existsSync(forbiddenTarget), false);

			// analyst 的普通交付：staged artifact 验证与目标未改。
			const analysisTarget = join(projectDir, "analysis.md");
			const analysis = await callTool(
				loadExtension(),
				"subagent",
				{
					action: "run",
					role: "analyst",
					task: "ANALYST_MEMO analyze local material",
					target: analysisTarget,
					resultContract: { target: analysisTarget, format: "markdown", invariants: ["contains:analysis result v1"] },
				},
				sessionContext("session-analyst", projectDir),
			);
			assert.equal(analysis.status, "completed");
			assert.equal(analysis.workspace.isolation, "staged-artifact-directory");
			assert.equal(existsSync(analysisTarget), false);
			assert.equal(analysis.resultContract?.artifact?.path, join(analysis.workspace.cwd, "analysis.md"));
		},
	);
});
