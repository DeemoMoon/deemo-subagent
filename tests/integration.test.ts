/**
 * Ticket 08 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent` 与 `subagent_apply integrate`，验证真实
 * Supervisor / Pi RPC / 本地 IPC / 持久 session 与真实 Git 仓库上的：
 * - integrate 只接受确切的 Reviewed Commit，经过 Approval Policy 与单次 Approval Token
 * - 目标分支、Base State 或工作区发生漂移时 blocked，且不修改目标分支
 * - 脏工作树与冲突不会被自动修复、rebase、merge 或 force
 * - 成功集成记录实际目标 commit、目标位置和验证证据，并保留 Run Workspace
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const originalCancelGrace = process.env.PI_SUBAGENT_CANCEL_GRACE_MS;

function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function writeFile(filePath: string, content: string): void {
	mkdirSync(join(filePath, ".."), { recursive: true });
	writeFileSync(filePath, content);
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

function sse(record: unknown): string {
	return `data: ${JSON.stringify(record)}\n\n`;
}

function completionChunk(
	delta: Record<string, unknown>,
	finishReason: string | null,
	usage?: Record<string, number>,
): string {
	return sse({
		id: "chatcmpl-integration",
		object: "chat.completion.chunk",
		created: 1700000000,
		model: "tracer-model",
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...(usage ? { usage } : {}),
	});
}

interface ModelFixture {
	baseUrl: string;
	close(): Promise<void>;
}

async function startModelFixture(): Promise<ModelFixture> {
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

			const sendText = (text: string) => {
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: text }, null));
				res.write(
					completionChunk({}, "stop", {
						prompt_tokens: 30,
						completion_tokens: 10,
						total_tokens: 40,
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

			if (userText.includes("REVIEW_APPROVE") || userText.includes("REVIEW_REJECT")) {
				if (!hasToolResult && userText.includes("REVIEW_APPROVE")) {
					const fileMatch = userText.match(/REVIEW_FILE:([^\s]+)/);
					const file = fileMatch?.[1] ?? "feature.txt";
					assert.ok(toolNames.includes("read"), "reviewer 应只获得显式只读工具");
					callTool("read", { path: file });
					return;
				}
				if (!hasToolResult && userText.includes("REVIEW_REJECT")) {
					sendText("REVIEW: REJECTED\nCritical issue found in candidate commit.");
					return;
				}
				const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
				if (userText.includes("REVIEW_APPROVE")) {
					if (!toolText.includes("implemented-fixture")) {
						sendText(`REVIEW: REJECTED\nCandidate file content missing: ${toolText}`);
						return;
					}
					sendText("REVIEW: APPROVED\nScope verified against candidate commit.");
					return;
				}
			}

			if (userText.includes("IMPLEMENTER_EDIT")) {
				if (!hasToolResult) {
					if (!toolNames.includes("write")) {
						sendText("write tool unavailable");
						return;
					}
					callTool("write", { path: "feature.txt", content: "implemented-fixture-v1\n" });
					return;
				}
				sendText("Implemented the requested change for integration.");
				return;
			}

			const toolText = String(toolMessages[toolMessages.length - 1]?.content ?? "");
			if (hasToolResult) sendText(`Tool result: ${toolText}`);
			else sendText("completed-ok fixture-alpha-42");
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	return {
		baseUrl,
		close: () =>
			new Promise<void>((resolve, reject) => {
				for (const res of openResponses) res.destroy();
				for (const socket of sockets) socket.destroy();
				server.close((error) => (error ? reject(error) : resolve()));
			}),
	};
}

function loadTools(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		on: () => undefined,
		sendMessage: () => undefined,
		appendEntry: () => undefined,
	};
	subagent(pi as never);
	return tools;
}

async function callTool(toolName: string, params: Record<string, unknown>, ctx: any): Promise<any> {
	const tool = loadTools().get(toolName);
	assert.ok(tool, `${toolName} 工具必须已注册`);
	const raw = await tool.execute(`call-${Math.random().toString(36).slice(2)}`, params, undefined, undefined, ctx);
	return JSON.parse(raw.content[0].text);
}

function ctxFor(cwd: string, sessionId = "session-08", options: {
	hasUI?: boolean;
	confirm?: (title: string, message: string) => boolean;
	onConfirm?: (title: string, message: string) => void;
} = {}): any {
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

function initGitRepo(dir: string): { baseCommit: string; baseBranch: string } {
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.name", "Test User"]);
	git(dir, ["config", "user.email", "test-user@example.invalid"]);
	writeFile(join(dir, "fixture.txt"), "fixture-alpha-42\n");
	git(dir, ["add", "fixture.txt"]);
	git(dir, ["commit", "-q", "-m", "base state"]);
	return {
		baseCommit: git(dir, ["rev-parse", "HEAD"]),
		baseBranch: git(dir, ["branch", "--show-current"]),
	};
}

function newRepo(prefix: string): { dir: string; baseCommit: string; baseBranch: string } {
	const dir = tempDir(prefix);
	return { dir, ...initGitRepo(dir) };
}

async function implementAndApproveReview(repoDir: string, sessionPrefix = "session-08"): Promise<any> {
	const implementer = await callTool(
		"subagent",
		{ action: "run", role: "implementer", task: "IMPLEMENTER_EDIT modify feature.txt for integration" },
		ctxFor(repoDir, `${sessionPrefix}-implementer`),
	);
	assert.equal(implementer.status, "completed");
	assert.ok(implementer.result?.candidateCommit?.sha);
	const review = await callTool(
		"subagent",
		{
			action: "review",
			taskId: implementer.taskId,
			runId: implementer.runId,
			task: "REVIEW_APPROVE review the candidate commit for integration",
		},
		ctxFor(repoDir, `${sessionPrefix}-review`),
	);
	assert.equal(review.status, "completed");
	assert.ok(review.result?.reviewedCommit?.sha);
	return { implementer, review };
}

function assertNoApprovalToken(value: unknown, label: string): void {
	const serialized = JSON.stringify(value);
	assert.equal(/\btoken\b/i.test(serialized), false, `${label} 不得暴露 Approval Token`);
	assert.equal(/approvalToken/i.test(serialized), false, `${label} 不得暴露 approvalToken`);
}

describe("Ticket 08：Approval-gated Integration", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;

	before(async () => {
		process.env.PI_SUBAGENT_CANCEL_GRACE_MS = "100";
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-integration-agent-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalCancelGrace === undefined) delete process.env.PI_SUBAGENT_CANCEL_GRACE_MS;
		else process.env.PI_SUBAGENT_CANCEL_GRACE_MS = originalCancelGrace;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"integrate 经审批确认后只应用确切 Reviewed Commit，记录目标 commit/证据并保留 Run Workspace",
		{ timeout: 60000 },
		async () => {
			const repo = newRepo("subagent-integration-success-");
			const { implementer, review } = await implementAndApproveReview(repo.dir, "session-08-success");
			const reviewed = review.result.reviewedCommit;
			const targetBranch = repo.baseBranch;

			// 无 UI：保持 awaiting-approval，不修改目标分支。
			const pending = await callTool(
				"subagent_apply",
				{
					action: "integrate",
					taskId: review.taskId,
					runId: review.runId,
					target: targetBranch,
				},
				ctxFor(repo.dir, "session-08-success-no-ui", { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.sideEffect, "controlled-delivery");
			assert.equal(pending.approval?.status, "pending");
			assert.equal(pending.approval?.action, "integrate");
			assert.equal(pending.approval?.sideEffect, "controlled-delivery");
			assert.match(String(pending.approval?.target ?? ""), new RegExp(targetBranch));
			assert.ok(pending.approval?.summary);
			assert.ok(pending.approval?.impact);
			assertNoApprovalToken(pending, "integrate pending");
			assert.equal(git(repo.dir, ["rev-parse", targetBranch]).trim(), repo.baseCommit);
			assert.equal(existsSync(join(repo.dir, "feature.txt")), false);

			// 活跃 Pi UI 确认：内部单次 Token 被消费并执行 fast-forward Integration。
			const confirmCalls: Array<{ title: string; message: string }> = [];
			const integrated = await callTool(
				"subagent_apply",
				{
					action: "integrate",
					taskId: review.taskId,
					runId: review.runId,
					target: targetBranch,
				},
				ctxFor(repo.dir, "session-08-success-confirm", {
					hasUI: true,
					onConfirm: (title, message) => confirmCalls.push({ title, message }),
					confirm: () => true,
				}),
			);
			assert.equal(confirmCalls.length, 1);
			assert.match(confirmCalls[0].message, /integrat/i);
			assert.match(confirmCalls[0].message, new RegExp(reviewed.sha));
			assert.match(confirmCalls[0].message, new RegExp(targetBranch));
			assert.equal(integrated.status, "completed");
			assert.equal(integrated.taskId, review.taskId);
			assert.equal(integrated.runId, review.runId);
			assert.equal(integrated.approval?.status, "approved");
			assert.equal(integrated.approval?.consumed, true);
			assertNoApprovalToken(integrated, "integrate completed");

			const integration = integrated.integration;
			assert.ok(integration, "成功集成必须记录 integration 证据");
			assert.equal(integration.status, "completed");
			assert.equal(integration.targetBranch, targetBranch);
			assert.equal(integration.branch, targetBranch);
			assert.equal(integration.repositoryRoot, repo.dir);
			assert.equal(integration.baseStateCommit, repo.baseCommit);
			assert.equal(integration.reviewedCommitSha, reviewed.sha);
			assert.equal(integration.targetCommit?.sha, reviewed.sha);
			assert.equal(integration.commit?.sha, reviewed.sha);
			assert.equal(git(repo.dir, ["rev-parse", targetBranch]).trim(), reviewed.sha);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), reviewed.sha);
			assert.equal(git(repo.dir, ["show", `${reviewed.sha}:feature.txt`]).trim(), "implemented-fixture-v1");
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8").trim(), "implemented-fixture-v1");
			assert.equal(git(repo.dir, ["status", "--porcelain"]), "");
			assert.ok(
				integrated.validation.evidence.some(
					(line: string) => line.includes(reviewed.sha) && line.includes(targetBranch),
				),
				"验证证据必须记录确切 commit 与目标分支",
			);
			assert.ok(
				integrated.audit.some(
					(entry: any) =>
						entry.sessionId === "session-08-success-confirm" && /integrat|approval/i.test(entry.action),
				),
			);

			// Run Workspace、候选分支和持久 session 必须保留到显式 cleanup。
			assert.equal(existsSync(implementer.workspace.worktree), true);
			assert.equal(existsSync(review.workspace.worktree), true);
			assert.equal(existsSync(implementer.workspace.sessionFile), true);
			assert.ok(git(repo.dir, ["branch", "--list", implementer.workspace.branch]).trim());
		},
	);

	test(
		"未审查、被拒绝或非 Reviewed Commit 的 intégrate 在审批前 blocked，不修改目标分支",
		{ timeout: 60000 },
		async () => {
			const repo = newRepo("subagent-integration-unreviewed-");
			const implementer = await callTool(
				"subagent",
				{ action: "run", role: "implementer", task: "IMPLEMENTER_EDIT modify feature.txt without review" },
				ctxFor(repo.dir, "session-08-unreviewed-implementer"),
			);
			assert.equal(implementer.status, "completed");
			const pending = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: implementer.taskId, runId: implementer.runId },
				ctxFor(repo.dir, "session-08-unreviewed-apply", { hasUI: false }),
			);
			assert.equal(pending.status, "blocked");
			assert.match(pending.reason ?? "", /Reviewed Commit|review/i);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), repo.baseCommit);
			assert.equal(existsSync(join(repo.dir, "feature.txt")), false);

			const review = await callTool(
				"subagent",
				{
					action: "review",
					taskId: implementer.taskId,
					task: "REVIEW_REJECT reject candidate for integration",
				},
				ctxFor(repo.dir, "session-08-rejected-review"),
			);
			const rejectedIntegrate = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId },
				ctxFor(repo.dir, "session-08-rejected-integrate"),
			);
			assert.equal(rejectedIntegrate.status, "blocked");
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), repo.baseCommit);
			assert.equal(existsSync(join(repo.dir, "feature.txt")), false);
		},
	);

	test(
		"目标分支/Base State 发生漂移时 blocked，审批等待期间漂移也无法执行 Integration",
		{ timeout: 60000 },
		async () => {
			const repo = newRepo("subagent-integration-drift-");
			const { review } = await implementAndApproveReview(repo.dir, "session-08-drift");

			// 先请求审批（无 UI），随后目标分支被推进。
			const pending = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId, target: repo.baseBranch },
				ctxFor(repo.dir, "session-08-drift-pending", { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			writeFile(join(repo.dir, "feature.txt"), "advanced-on-main\n");
			git(repo.dir, ["add", "feature.txt"]);
			git(repo.dir, ["commit", "-q", "-m", "advance main after review"]);
			const advancedHead = git(repo.dir, ["rev-parse", "HEAD"]);

			const confirmCalls: string[] = [];
			const blocked = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId, target: repo.baseBranch },
				ctxFor(repo.dir, "session-08-drift-confirm", {
					hasUI: true,
					onConfirm: (title) => confirmCalls.push(title),
					confirm: () => true,
				}),
			);
			assert.equal(blocked.status, "blocked");
			assert.match(blocked.reason ?? "", /Base State|drift|changed|advanced|conflict/i);
			assert.equal(confirmCalls.length, 0, "目标漂移必须在审批前 blocked");
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), advancedHead);
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8"), "advanced-on-main\n");
			assert.equal(blocked.approval?.consumed === true, false);
		},
	);

	test(
		"目标工作区不干净时 blocked，不自动修复或覆盖本地修改",
		{ timeout: 60000 },
		async () => {
			const repo = newRepo("subagent-integration-dirty-");
			const { review } = await implementAndApproveReview(repo.dir, "session-08-dirty");
			writeFile(join(repo.dir, "fixture.txt"), "local-dirty-change\n");

			const confirmCalls: string[] = [];
			const blocked = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId, target: repo.baseBranch },
				ctxFor(repo.dir, "session-08-dirty-confirm", {
					hasUI: true,
					onConfirm: (title) => confirmCalls.push(title),
					confirm: () => true,
				}),
			);
			assert.equal(blocked.status, "blocked");
			assert.match(blocked.reason ?? "", /clean|dirty|working tree|uncommitted/i);
			assert.equal(confirmCalls.length, 0);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), repo.baseCommit);
			assert.equal(readFileSync(join(repo.dir, "fixture.txt"), "utf-8"), "local-dirty-change\n");
			assert.equal(existsSync(join(repo.dir, "feature.txt")), false);
		},
	);

	test(
		"目标分支出现冲突变更时 blocked，不自动 rebase/merge/force 且目标分支保持不变",
		{ timeout: 60000 },
		async () => {
			const repo = newRepo("subagent-integration-conflict-");
			const { review } = await implementAndApproveReview(repo.dir, "session-08-conflict");

			writeFile(join(repo.dir, "feature.txt"), "conflicting-main-change\n");
			git(repo.dir, ["add", "feature.txt"]);
			git(repo.dir, ["commit", "-q", "-m", "conflicting change on main"]);
			const conflictHead = git(repo.dir, ["rev-parse", "HEAD"]);

			const blocked = await callTool(
				"subagent_apply",
				{ action: "integrate", taskId: review.taskId, runId: review.runId, target: repo.baseBranch },
				ctxFor(repo.dir, "session-08-conflict-confirm", {
					hasUI: true,
					confirm: () => true,
				}),
			);
			assert.equal(blocked.status, "blocked");
			assert.match(blocked.reason ?? "", /conflict|Base State|drift|changed|advanced/i);
			assert.equal(git(repo.dir, ["rev-parse", "HEAD"]).trim(), conflictHead);
			assert.equal(git(repo.dir, ["status", "--porcelain"]), "");
			assert.equal(readFileSync(join(repo.dir, "feature.txt"), "utf-8"), "conflicting-main-change\n");
			assert.equal(existsSync(join(review.workspace.worktree, "feature.txt")), true);
		},
	);
});
