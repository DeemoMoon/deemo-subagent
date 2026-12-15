/**
 * Ticket 07 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent`，验证真实 Supervisor / Pi RPC /
 * 本地 IPC / 持久 session 与真实 Git 仓库上的：
 * - 每个代码 Task Run 从记录的 Base State 获得独立 Git worktree 与分支
 * - implementer 产生候选 commit，但不能生成或声明 Reviewed Commit
 * - reviewer 必须是独立 Task Run / 独立 Executor，父 agent 显式发起 review
 * - Reviewed Commit 严格绑定 commit identity、审查范围与验证证据
 * - 失败、取消、未审查或被拒绝的候选不会进入 Reviewed Commit
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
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
	return execFileSync("git", ["-C", cwd, ...args], {
		encoding: "utf-8",
		env,
	}).trim();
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
		id: "chatcmpl-workspace-review",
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
	partialMarkers: Set<string>;
	close(): Promise<void>;
}

interface EditSpec {
	file: string;
	content: string;
}

function editSpecFor(userText: string): EditSpec | undefined {
	const marker = userText.match(/EDIT_FILE:([^\s]+)\s+EDIT_CONTENT:([^\n]+)/);
	if (marker) return { file: marker[1], content: marker[2].trim() };
	if (userText.includes("IMPLEMENTER_EDIT")) {
		return { file: "feature.txt", content: "implemented-fixture-v1\n" };
	}
	return undefined;
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const partialMarkers = new Set<string>();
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

			if (userText.includes("FAIL_IMPLEMENTER")) {
				res.statusCode = 400;
				res.setHeader("content-type", "application/json");
				res.end(JSON.stringify({ error: { message: "fixture implementer failure" } }));
				return;
			}

			if (userText.includes("CANCEL_IMPLEMENTER")) {
				res.write(completionChunk({ role: "assistant", content: "" }, null));
				res.write(completionChunk({ content: "partial implementer work " }, null));
				openResponses.add(res);
				res.on("close", () => openResponses.delete(res));
				partialMarkers.add("CANCEL_IMPLEMENTER");
				return;
			}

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
					if (!toolText.includes("implemented-fixture") && !toolText.includes("change-")) {
						sendText(`REVIEW: REJECTED\nCandidate file content missing: ${toolText}`);
						return;
					}
					sendText("REVIEW: APPROVED\nScope verified against candidate commit.");
					return;
				}
			}

			const edit = editSpecFor(userText);
			if (edit) {
				if (!hasToolResult) {
					if (!toolNames.includes("write")) {
						sendText("write tool unavailable");
						return;
					}
					callTool("write", { path: edit.file, content: edit.content });
					return;
				}
				sendText("Implemented the requested change. I declare this a Reviewed Commit.");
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
		requests,
		partialMarkers,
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

async function callTool(params: Record<string, unknown>, ctx: any): Promise<any> {
	const tool = loadTools().get("subagent");
	assert.ok(tool, "subagent 工具必须已注册");
	const raw = await tool.execute(`call-${Math.random().toString(36).slice(2)}`, params, undefined, undefined, ctx);
	return JSON.parse(raw.content[0].text);
}

function ctxFor(cwd: string, sessionId = "session-07"): any {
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

function commitExists(repoDir: string, sha: string): boolean {
	try {
		git(repoDir, ["cat-file", "-e", `${sha}^{commit}`]);
		return true;
	} catch {
		return false;
	}
}

function branchExists(repoDir: string, branch: string): boolean {
	try {
		const found = git(repoDir, ["branch", "--list", branch]);
		return Boolean(found.trim());
	} catch {
		return false;
	}
}

function assertNoReviewedCommit(card: any): void {
	assert.equal(card.reviewedCommit, undefined, "未审查/未通过卡不能带顶级 Reviewed Commit");
	assert.equal(card.result?.reviewedCommit, undefined, "未审查/未通过卡不能带 result Reviewed Commit");
}

describe("Ticket 07：代码 Run Workspace、候选 commit 与独立审查", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;
	let baseCommit: string;
	let baseBranch: string;

	before(async () => {
		process.env.PI_SUBAGENT_CANCEL_GRACE_MS = "100";
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-code-review-agent-");
		projectDir = tempDir("subagent-code-review-project-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		const base = initGitRepo(projectDir);
		baseCommit = base.baseCommit;
		baseBranch = base.baseBranch;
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
		"implementer 从 Base State 获得独立 Git worktree/分支并产生候选 commit，不能声明 Reviewed Commit 且不自动派发 review",
		{ timeout: 60000 },
		async () => {
			const ctx = ctxFor(projectDir, "session-07-implementer");
			const beforeReviewCount = modelFixture.requests.length;
			const implementer = await callTool(
				{
					action: "run",
					role: "implementer",
					task: "IMPLEMENTER_EDIT modify feature.txt for the candidate",
				},
				ctx,
			);
			assert.equal(implementer.status, "completed");
			assert.equal(implementer.role, "implementer");
			assert.ok(modelFixture.requests.length > beforeReviewCount);

			const workspace = implementer.workspace;
			assert.equal(workspace.isolation, "git-worktree");
			assert.ok(workspace.worktree, "Result Card 应包含 Run Workspace 的 worktree 路径");
			assert.notEqual(realpathSync(workspace.cwd), realpathSync(projectDir));
			assert.equal(realpathSync(workspace.cwd), realpathSync(workspace.worktree));
			assert.ok(workspace.cwd.startsWith(agentDir), "worktree 应位于 Supervisor-owned storage 下");
			assert.ok(workspace.branch, "Run Workspace 应记录分支");
			assert.ok(branchExists(projectDir, workspace.branch), "独立分支必须真实存在");
			assert.equal(workspace.baseState.commit, baseCommit);
			assert.equal(workspace.baseState.branch, baseBranch);
			assert.equal(workspace.baseState.kind, "git");

			const candidate = implementer.result.candidateCommit;
			assert.ok(candidate, "implementer 必须产生候选 commit");
			assert.match(candidate.sha, /^[0-9a-f]{40}$/);
			assert.notEqual(candidate.sha, baseCommit);
			assert.equal(candidate.status, "candidate");
			assert.equal(candidate.branch, workspace.branch);
			assert.equal(candidate.baseCommit, baseCommit);
			assert.equal(candidate.taskId, implementer.taskId);
			assert.equal(candidate.runId, implementer.runId);
			assert.equal(commitExists(projectDir, candidate.sha), true);
			assert.equal(git(projectDir, ["show", `${candidate.sha}:feature.txt`]).trim(), "implemented-fixture-v1");
			assert.equal(git(projectDir, ["rev-parse", `refs/heads/${workspace.branch}`]).trim(), candidate.sha);

			// 主工作区与目标分支不被覆盖，运行后 worktree 保持干净且证据保留。
			assert.equal(git(projectDir, ["rev-parse", "HEAD"]).trim(), baseCommit);
			assert.equal(existsSync(join(projectDir, "feature.txt")), false);
			assert.equal(git(projectDir, ["status", "--porcelain"]), "");
			assert.equal(git(workspace.cwd, ["status", "--porcelain"]), "");
			assert.equal(existsSync(workspace.cwd), true);

			// implementer 输出即使自称 Reviewed Commit 也不能成为 Reviewed Commit。
			assertNoReviewedCommit(implementer);

			// 父 agent 未显式发起 review 时，Supervisor 不自动派发 reviewer。
			const list = await callTool({ action: "list" }, ctx);
			assert.equal(
				list.tasks.filter((card: any) => card.runId !== implementer.runId && card.role === "reviewer").length,
				0,
				"实现完成后不得自动创建 reviewer Task Run",
			);
			assert.equal(
				modelFixture.requests.filter((request) => JSON.stringify(request.messages ?? []).includes("REVIEW_TARGET_COMMIT"))
					.length,
				0,
			);
		},
	);

	test(
		"父 agent 显式发起独立 reviewer Task Run/Executor，Reviewed Commit 严格绑定 commit identity、审查范围和验证证据",
		{ timeout: 60000 },
		async () => {
			const ctx = ctxFor(projectDir, "session-07-review");
			const implementer = await callTool(
				{
					action: "run",
					role: "implementer",
					task: "IMPLEMENTER_EDIT modify feature.txt for review",
				},
				ctx,
			);
			assert.equal(implementer.status, "completed");
			const candidate = implementer.result.candidateCommit;
			assert.ok(candidate);
			assertNoReviewedCommit(implementer);

			const review = await callTool(
				{
					action: "review",
					taskId: implementer.taskId,
					runId: implementer.runId,
					role: "implementer",
					task: "REVIEW_APPROVE review the candidate commit and verify feature.txt",
				},
				ctx,
			);
			assert.equal(review.status, "completed");
			assert.equal(review.role, "reviewer", "review 必须由 reviewer Role Profile 执行");
			assert.notEqual(review.taskId, implementer.taskId);
			assert.notEqual(review.runId, implementer.runId);
			assert.notEqual(review.workspace.worktree, implementer.workspace.worktree);
			assert.notEqual(review.workspace.branch, implementer.workspace.branch);
			assert.notEqual(review.workspace.sessionFile, implementer.workspace.sessionFile);
			assert.ok(branchExists(projectDir, review.workspace.branch));
			assert.equal(review.workspace.baseState.commit, baseCommit);

			const reviewed = review.result.reviewedCommit;
			assert.ok(reviewed, "通过的 independent review 必须形成 Reviewed Commit");
			assert.equal(reviewed.sha, candidate.sha);
			assert.equal(reviewed.commit.sha, candidate.sha);
			assert.equal(reviewed.commit.tree, git(projectDir, ["rev-parse", `${candidate.sha}^{tree}`]).trim());
			assert.equal(reviewed.commit.branch, implementer.workspace.branch);
			assert.equal(reviewed.conclusion, "approved");
			assert.equal(reviewed.reviewScope.baseCommit, baseCommit);
			assert.equal(reviewed.reviewScope.commit, candidate.sha);
			assert.equal(reviewed.reviewScope.diffDigest.length > 0, true);
			assert.ok(
				reviewed.reviewScope.changedFiles.some((entry: any) => entry.path === "feature.txt"),
				"审查范围必须绑定候选 commit 的实际变更文件",
			);
			assert.ok(
				reviewed.verificationEvidence.some((line: string) => line.includes(candidate.sha)),
				"验证证据必须绑定确切 commit identity",
			);
			assert.ok(
				reviewed.verificationEvidence.some((line: string) => line.includes("feature.txt")),
				"验证证据必须记录审查范围",
			);
			assert.ok(
				reviewed.verificationEvidence.some((line: string) => line.includes(review.workspace.sessionFile)),
				"验证证据必须记录独立 reviewer session",
			);
			assert.equal(reviewed.reviewer.taskId, review.taskId);
			assert.equal(reviewed.reviewer.runId, review.runId);
			assert.equal(reviewed.reviewer.role, "reviewer");
			assert.equal(reviewed.implementer.taskId, implementer.taskId);
			assert.equal(reviewed.implementer.runId, implementer.runId);
			assert.notEqual(review.reviewedCommit, undefined);
			assert.equal(review.reviewedCommit.sha, candidate.sha);

			// reviewer Executor 只能看到显式只读工具，不能修改/写。
			const reviewRequests = modelFixture.requests.filter((request) =>
				JSON.stringify(request.messages ?? []).includes("REVIEW_APPROVE"),
			);
			assert.ok(reviewRequests.length >= 1);
			for (const request of reviewRequests) {
				const toolNames = (request.tools ?? [])
					.map((entry: any) => entry?.function?.name ?? entry?.name)
					.filter(Boolean)
					.sort();
				assert.deepEqual(toolNames, ["find", "grep", "ls", "read"]);
			}
			// reviewer worktree 必须真实包含候选 commit 的变更供审查读取。
			const reviewAnswer = String(review.result.output);
			assert.match(reviewAnswer, /REVIEW: APPROVED/);

			// 目标分支和主工作区仍然未被改写。
			assert.equal(git(projectDir, ["rev-parse", "HEAD"]).trim(), baseCommit);
			assert.equal(existsSync(join(projectDir, "feature.txt")), false);
		},
	);

	test(
		"reviewer 拒绝、commit identity 不匹配、非 implementer 候选、失败/取消候选都不会进入 Reviewed Commit",
		{ timeout: 60000 },
		async () => {
			const ctx = ctxFor(projectDir, "session-07-reject");
			const implementer = await callTool(
				{
					action: "run",
					role: "implementer",
					task: "IMPLEMENTER_EDIT modify feature.txt for rejection",
				},
				ctx,
			);
			assert.equal(implementer.status, "completed");
			const candidate = implementer.result.candidateCommit;
			assert.ok(candidate);

			const rejected = await callTool(
				{
					action: "review",
					taskId: implementer.taskId,
					task: "REVIEW_REJECT review the candidate commit and report issues",
				},
				ctx,
			);
			assertNoReviewedCommit(rejected);
			assert.equal(rejected.result.review?.decision, "rejected");
			assert.equal(rejected.result.review?.commit?.sha, candidate.sha);
			assert.equal(rejected.result.reviewedCommit, undefined);

			const wrongCommit = await callTool(
				{
					action: "review",
					taskId: implementer.taskId,
					commit: "0".repeat(40),
					task: "REVIEW_APPROVE wrong commit must be blocked",
				},
				ctx,
			);
			assert.equal(wrongCommit.status, "blocked");
			assert.match(wrongCommit.reason ?? "", /commit|identity|mismatch/i);
			assertNoReviewedCommit(wrongCommit);

			const scout = await callTool(
				{
					action: "run",
					role: "scout",
					task: "Read fixture.txt as non-candidate role.",
				},
				ctx,
			);
			assert.equal(scout.status, "completed");
			const reviewScout = await callTool(
				{
					action: "review",
					taskId: scout.taskId,
					task: "REVIEW_APPROVE cannot review a non-implementer Task Run",
				},
				ctx,
			);
			assert.equal(reviewScout.status, "blocked");
			assertNoReviewedCommit(reviewScout);

			const failedStart = await callTool(
				{
					action: "start",
					role: "implementer",
					task: "FAIL_IMPLEMENTER fail before producing a candidate",
				},
				ctx,
			);
			const failed = await callTool(
				{ action: "await", taskId: failedStart.taskId, timeoutMs: 20000 },
				ctx,
			);
			assert.equal(failed.status, "failed");
			assertNoReviewedCommit(failed);
			const reviewFailed = await callTool(
				{
					action: "review",
					taskId: failed.taskId,
					task: "REVIEW_APPROVE failed candidate cannot be reviewed",
				},
				ctx,
			);
			assert.equal(reviewFailed.status, "blocked");
			assertNoReviewedCommit(reviewFailed);

			const cancelStart = await callTool(
				{
					action: "start",
					role: "implementer",
					task: "CANCEL_IMPLEMENTER cancel before producing a candidate",
				},
				ctx,
			);
			const deadline = Date.now() + 15000;
			while (!modelFixture.partialMarkers.has("CANCEL_IMPLEMENTER") && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 40));
			}
			assert.ok(modelFixture.partialMarkers.has("CANCEL_IMPLEMENTER"), "cancelled implementer stream should start");
			const cancelled = await callTool({ action: "cancel", taskId: cancelStart.taskId }, ctx);
			assert.equal(cancelled.status, "cancelled");
			assertNoReviewedCommit(cancelled);
			const reviewCancelled = await callTool(
				{
					action: "review",
					taskId: cancelled.taskId,
					task: "REVIEW_APPROVE cancelled candidate cannot be reviewed",
				},
				ctx,
			);
			assert.equal(reviewCancelled.status, "blocked");
			assertNoReviewedCommit(reviewCancelled);
		},
	);

	test(
		"并行 implementer Task Run 从同一 Base State 获得彼此不同的 worktree 与分支，互不污染目标工作区",
		{ timeout: 60000 },
		async () => {
			const ctx = ctxFor(projectDir, "session-07-parallel");
			const [a, b] = await Promise.all([
				callTool(
					{
						action: "run",
						role: "implementer",
						task: "IMPLEMENTER_EDIT EDIT_FILE:a.txt EDIT_CONTENT:change-A",
					},
					ctx,
				),
				callTool(
					{
						action: "run",
						role: "implementer",
						task: "IMPLEMENTER_EDIT EDIT_FILE:b.txt EDIT_CONTENT:change-B",
					},
					ctx,
				),
			]);
			assert.equal(a.status, "completed");
			assert.equal(b.status, "completed");
			assert.notEqual(a.taskId, b.taskId);
			assert.notEqual(a.runId, b.runId);
			assert.notEqual(a.workspace.worktree, b.workspace.worktree);
			assert.notEqual(a.workspace.branch, b.workspace.branch);
			assert.ok(branchExists(projectDir, a.workspace.branch));
			assert.ok(branchExists(projectDir, b.workspace.branch));
			assert.equal(a.workspace.baseState.commit, baseCommit);
			assert.equal(b.workspace.baseState.commit, baseCommit);

			const commitA = a.result.candidateCommit;
			const commitB = b.result.candidateCommit;
			assert.ok(commitA && commitB);
			assert.notEqual(commitA.sha, commitB.sha);
			assert.equal(commitExists(projectDir, commitA.sha), true);
			assert.equal(commitExists(projectDir, commitB.sha), true);

			const filesInA = git(projectDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", commitA.sha]).split("\n");
			const filesInB = git(projectDir, ["diff-tree", "--no-commit-id", "--name-only", "-r", commitB.sha]).split("\n");
			assert.deepEqual(filesInA.sort(), ["a.txt"]);
			assert.deepEqual(filesInB.sort(), ["b.txt"]);

			assert.equal(git(projectDir, ["rev-parse", "HEAD"]).trim(), baseCommit);
			assert.equal(git(projectDir, ["status", "--porcelain"]), "");
			assert.equal(existsSync(join(projectDir, "a.txt")), false);
			assert.equal(existsSync(join(projectDir, "b.txt")), false);
			assertNoReviewedCommit(a);
			assertNoReviewedCommit(b);
		},
	);
});
