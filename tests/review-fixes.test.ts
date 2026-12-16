/**
 * Regression coverage for the integration-branch code review findings.
 *
 * All behavior is exercised through the public Pi tool seam with the real
 * local Supervisor, real Pi RPC Executor, local IPC and deterministic local
 * model/Provider fixtures unless a check is explicitly a build/security
 * boundary probe.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import net from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";
import {
	callTool,
	completionChunk,
	createTempTracker,
	loadExtension,
	providerExtensionSource,
	sessionContext,
	startModelFixture,
	stopSupervisorForCleanup,
	waitFor,
	waitForSupervisorStop,
	writeFile,
	writeModelsConfig,
	type ModelFixture,
} from "./support/harness.ts";
import { createLineAssembler } from "../extensions/subagent/line.ts";
import { currentIdentity } from "../extensions/subagent/identity.mjs";

const temp = createTempTracker();
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalApprovalTtl = process.env.PI_SUBAGENT_APPROVAL_TTL_MS;
const originalIdleTimeout = process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS;
const originalBackgroundWait = process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS;

const TASK_MARKERS = [
	"ROLE_PARENT",
	"ROLE_CHILD",
	"RETENTION_OVERRIDE_SHORT",
	"RETENTION_OVERRIDE_LONG",
	"READONLY_TARGET",
	"APPROVAL_TTL_TASK",
	"SLOW_BACKGROUND_TASK",
	"IMPL_MALFORMED",
	"IMPL_AMBIGUOUS",
	"IMPL_MULTI",
	"REVIEW_MALFORMED",
	"REVIEW_AMBIGUOUS",
	"REVIEW_APPROVE_ONE",
	"REVIEW_APPROVE_TWO",
	"PROJECT_ROLE_TASK",
];

function markerFor(body: any): string | undefined {
	const serialized = JSON.stringify(body?.messages ?? []);
	return TASK_MARKERS.find((marker) => serialized.includes(marker));
}

function hasToolResult(body: any): boolean {
	const messages: any[] = Array.isArray(body?.messages) ? body.messages : [];
	return messages.some((message) => message?.role === "tool");
}

function taskDir(agentDir: string, taskId: string): string | undefined {
	const scopes = join(agentDir, "subagent-supervisor", "scopes");
	if (!existsSync(scopes)) return undefined;
	for (const scope of readdirSync(scopes)) {
		const candidate = join(scopes, scope, "tasks", taskId);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function ageTaskRecord(agentDir: string, taskId: string, ageDays: number): void {
	const dir = taskDir(agentDir, taskId);
	assert.ok(dir, `task dir for ${taskId} must exist`);
	const file = join(dir, "task.json");
	const parsed = JSON.parse(readFileSync(file, "utf-8"));
	const old = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000).toISOString();
	parsed.card = parsed.card ?? {};
	parsed.card.createdAt = old;
	parsed.card.updatedAt = old;
	writeFileSync(file, JSON.stringify(parsed, null, 2));
}

function git(cwd: string, args: string[]): string {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
	for (const key of Object.keys(env)) {
		if (key.startsWith("GIT_") && key !== "GIT_CONFIG_GLOBAL" && key !== "GIT_CONFIG_NOSYSTEM") delete env[key];
	}
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env }).trim();
}

function initRepo(prefix: string): { dir: string; baseBranch: string; baseCommit: string } {
	const dir = temp.dir(prefix);
	git(dir, ["init", "-q", "-b", "main"]);
	git(dir, ["config", "user.name", "Test User"]);
	git(dir, ["config", "user.email", "test-user@example.invalid"]);
	writeFile(join(dir, "fixture.txt"), "fixture-alpha-42\n");
	git(dir, ["add", "fixture.txt"]);
	git(dir, ["commit", "-q", "-m", "base state"]);
	return { dir, baseBranch: "main", baseCommit: git(dir, ["rev-parse", "HEAD"]) };
}

function writeConfig(agentDir: string, config: unknown): void {
	writeFile(join(agentDir, "subagent", "config.json"), JSON.stringify(config, null, 2));
}

function writeBundles(agentDir: string, config: unknown): void {
	writeFile(join(agentDir, "subagent", "bundles.json"), JSON.stringify(config, null, 2));
}

function rawIpfsCall(
	agentDir: string,
	steps: Array<{ method: string; params: Record<string, unknown> }>,
): Promise<any[]> {
	const socketPath = join(agentDir, "subagent-supervisor", "supervisor.sock");
	const identity = currentIdentity();
	return new Promise((resolve, reject) => {
		const socket = net.createConnection(socketPath);
		const results: any[] = [];
		let buffer = "";
		let index = 0;
		const sendNext = () => {
			if (index >= steps.length) {
				socket.end();
				resolve(results);
				return;
			}
			const step = steps[index];
			const request = {
				id: `raw-${index}-${Date.now()}`,
				method: step.method,
				params: step.params,
				protocol: identity.protocol,
				buildId: identity.buildId,
				clientPid: process.pid,
			};
			pendingId = request.id;
			index++;
			socket.write(`${JSON.stringify(request)}\n`);
		};
		let pendingId: string | undefined;
		socket.setEncoding("utf8");
		socket.on("connect", sendNext);
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				if (!line.trim()) continue;
				const record = JSON.parse(line);
				if (record.id !== pendingId) continue;
				results.push(record);
				sendNext();
			}
		});
		socket.on("error", reject);
	});
}

describe("代码审查修复回归：安全、约束、只读与文档契约", () => {
	let model: ModelFixture;
	let agentDir: string;

	before(async () => {
		model = await startModelFixture((body, { writeText, callTool }) => {
			const marker = markerFor(body);
			if (marker === "SLOW_BACKGROUND_TASK") {
				writeText("SLOW_BACKGROUND_TASK-complete", 500);
				return;
			}
			if (marker?.startsWith("IMPL_")) {
				if (!hasToolResult(body)) {
					callTool("write", { path: "feature.txt", content: `${marker}-content\n` });
					return;
				}
				writeText(`${marker} implemented`);
				return;
			}
			if (marker === "REVIEW_MALFORMED") {
				writeText("Looks good to me without an explicit review token.");
				return;
			}
			if (marker === "REVIEW_AMBIGUOUS") {
				writeText("REVIEW: APPROVED\nREVIEW: REJECTED");
				return;
			}
			if (marker === "REVIEW_APPROVE_ONE" || marker === "REVIEW_APPROVE_TWO") {
				writeText("REVIEW: APPROVED\nScope and evidence verified.");
				return;
			}
			const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
			const toolMessages = messages.filter((message) => message.role === "tool");
			if (toolMessages.length > 0) {
				writeText(`tool-result:${String(toolMessages[toolMessages.length - 1]?.content ?? "")}`);
				return;
			}
			writeText(`${marker ?? "TASK"}-complete fixture-alpha-42`);
		});
		agentDir = temp.dir("review-fixes-agent-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		writeModelsConfig(agentDir, model.baseUrl);
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await model.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalApprovalTtl === undefined) delete process.env.PI_SUBAGENT_APPROVAL_TTL_MS;
		else process.env.PI_SUBAGENT_APPROVAL_TTL_MS = originalApprovalTtl;
		if (originalIdleTimeout === undefined) delete process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS;
		else process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS = originalIdleTimeout;
		if (originalBackgroundWait === undefined) delete process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS;
		else process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS = originalBackgroundWait;
		temp.cleanup();
	});

	test("项目工作区配置不静默生效；显式确认/拒绝/无效配置均有审计且不扩展能力", { timeout: 60000 }, async () => {
		const projectDir = temp.dir("review-project-config-");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		writeFile(join(projectDir, "project-only-resource.txt"), "PROJECT_RELATIVE_SECRET\n");
		writeFile(
			join(projectDir, ".pi", "agents", "project-scout.md"),
			"---\nname: project-scout\ndescription: Project role requires confirmation\nbundle: local-artifacts\ncapabilities: [local-artifacts]\nworkspaceStrategy: isolated-write\n---\n\nProject role prompt.\n",
		);
		writeFile(
			join(projectDir, ".pi", "bundles.json"),
			JSON.stringify(
				{
					bundles: [
						{
							name: "local-artifacts",
							sideEffect: "isolated-write",
							capabilities: ["local-artifacts"],
							providers: [
								{
									id: "project-provider",
									capabilities: ["local-artifacts"],
									sideEffect: "isolated-write",
									tools: ["read"],
									probe: { type: "builtin", tools: ["read"] },
								},
							],
						},
					],
				},
				null,
				2,
			),
		);
		// Relative resources must resolve only against the trusted config dir,
		// never against the project cwd.
		writeBundles(agentDir, {
			providers: [
				{
					id: "user-relative-resource",
					bundle: "code-read",
					capabilities: ["code-read"],
					sideEffect: "read",
					tools: ["read"],
					inputResources: ["project-only-resource.txt"],
					probe: { type: "builtin", tools: ["read"] },
				},
			],
		});
		writeConfig(agentDir, {});

		const extension = loadExtension();
		const noUiCtx = sessionContext("project-no-ui", projectDir);
		const before = model.requests.length;
		const untrusted = await callTool(extension, "subagent", { action: "providers" }, noUiCtx);
		assert.equal(untrusted.providers.some((provider: any) => provider.id === "project-provider"), false);
		assert.equal(untrusted.roles.some((role: any) => role.name === "project-scout"), false);
		assert.ok((untrusted.projectConfig?.pending?.length ?? 0) >= 2);
		const relativeProvider = untrusted.providers.find((provider: any) => provider.id === "user-relative-resource");
		assert.equal(relativeProvider.available, false, "项目 cwd 不能作为相对资源回退");
		assert.ok(
			relativeProvider.probe.evidence.some((line: string) => line.includes(join(agentDir, "subagent", "project-only-resource.txt"))),
			"相对资源应锚定在 agentDir 配置目录",
		);
		assert.equal(relativeProvider.probe.evidence.some((line: string) => line.includes(projectDir)), false);

		const blockedRun = await callTool(
			extension,
			"subagent",
			{ action: "start", role: "project-scout", task: "PROJECT_ROLE_TASK must not run untrusted" },
			noUiCtx,
		);
		assert.equal(blockedRun.status, "blocked");
		assert.match(blockedRun.reason ?? "", /Unknown Role Profile/i);
		assert.equal(model.requests.length, before);

		const prompts: Array<{ title: string; message: string }> = [];
		const confirmCtx = sessionContext("project-confirm", projectDir, {
			hasUI: true,
			onConfirm: (title, message) => prompts.push({ title, message }),
			confirm: () => true,
		});
		const trusted = await callTool(extension, "subagent", { action: "providers" }, confirmCtx);
		assert.equal(prompts.length, 1);
		assert.match(prompts[0].title, /Trust project configuration/i);
		assert.ok(trusted.providers.some((provider: any) => provider.id === "project-provider"));
		assert.ok(trusted.roles.some((role: any) => role.name === "project-scout"));
		assert.ok(
			(trusted.projectConfig?.audit ?? []).some(
				(entry: any) => entry.action === "project-config-confirmed" && entry.decision === "trusted",
			),
			"项目配置确认必须记录审计",
		);

		const projectRun = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "project-scout", task: "PROJECT_ROLE_TASK run with trusted project role" },
			confirmCtx,
		);
		assert.equal(projectRun.status, "completed");

		// Content change changes the digest and requires explicit re-confirmation.
		writeFile(
			join(projectDir, ".pi", "bundles.json"),
			JSON.stringify(
				{
					bundles: [
						{
							name: "local-artifacts",
							sideEffect: "isolated-write",
							capabilities: ["local-artifacts"],
							providers: [
								{
									id: "project-provider-changed",
									capabilities: ["local-artifacts"],
									sideEffect: "isolated-write",
									tools: ["read"],
									probe: { type: "builtin", tools: ["read"] },
								},
							],
						},
					],
				},
				null,
				2,
			),
		);
		const denyPrompts: string[] = [];
		const denyCtx = sessionContext("project-deny", projectDir, {
			hasUI: true,
			onConfirm: (title) => denyPrompts.push(title),
			confirm: () => false,
		});
		const denied = await callTool(extension, "subagent", { action: "providers" }, denyCtx);
		assert.equal(denyPrompts.length, 1);
		assert.equal(denied.providers.some((provider: any) => provider.id === "project-provider-changed"), false);
		assert.ok(
			(denied.projectConfig?.audit ?? []).some((entry: any) => entry.action === "project-config-denied"),
			"拒绝项目配置也必须记录审计",
		);

		const reconfirmCtx = sessionContext("project-reconfirm", projectDir, {
			hasUI: true,
			confirm: () => true,
		});
		const reconfirmed = await callTool(extension, "subagent", { action: "providers" }, reconfirmCtx);
		assert.ok(reconfirmed.providers.some((provider: any) => provider.id === "project-provider-changed"));

		const invalidProject = temp.dir("review-project-invalid-");
		writeFile(join(invalidProject, "fixture.txt"), "fixture-alpha-42\n");
		writeFile(join(invalidProject, ".pi", "subagent", "bundles.json"), "{ invalid json");
		const invalid = await callTool(
			extension,
			"subagent",
			{ action: "providers" },
			sessionContext("project-invalid", invalidProject),
		);
		assert.ok((invalid.projectConfig?.invalid?.length ?? 0) >= 1);
		assert.ok(
			(invalid.projectConfig?.audit ?? []).some((entry: any) => entry.action === "project-config-invalid"),
		);
		writeBundles(agentDir, {});
	});

	test("Role Profile 约束在创建 Run 前强制执行，Capability Probe 记录已检查资源证据", { timeout: 60000 }, async () => {
		writeConfig(agentDir, {
			roles: {
				scout: {
					allowSubagent: true,
					maxDelegationDepth: 2,
					allowedSubagents: ["scout"],
					maxSideEffect: "read",
					allowedResultContracts: ["findings"],
					allowedWorkspaceStrategies: ["read-only"],
				},
				implementer: { maxSideEffect: "read" },
				author: { maxSideEffect: "read" },
			},
		});
		writeBundles(agentDir, {});
		const extension = loadExtension();
		const projectDir = temp.dir("review-role-project-");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		const ctx = sessionContext("role-ctx", projectDir);

		const parent = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "scout", task: "ROLE_PARENT produce findings" },
			ctx,
		);
		assert.equal(parent.status, "completed");

		const before = model.requests.filter((request) =>
			JSON.stringify(request.messages ?? []).includes("ROLE_CHILD_BLOCKED"),
		).length;
		const blockedChild = await callTool(
			extension,
			"subagent",
			{
				action: "start",
				role: "implementer",
				task: "ROLE_CHILD_BLOCKED not allowed by parent",
				parentTaskId: parent.taskId,
			},
			ctx,
		);
		assert.equal(blockedChild.status, "blocked");
		assert.match(blockedChild.reason ?? "", /parent Role Profile|not allowed|authority/i);
		assert.equal(
			model.requests.filter((request) => JSON.stringify(request.messages ?? []).includes("ROLE_CHILD_BLOCKED")).length,
			before,
		);

		const allowedChild = await callTool(
			extension,
			"subagent",
			{
				action: "run",
				role: "scout",
				task: "ROLE_CHILD allowed child",
				parentTaskId: parent.taskId,
			},
			ctx,
		);
		assert.equal(allowedChild.status, "completed");

		const badContract = await callTool(
			extension,
			"subagent",
			{
				action: "start",
				role: "scout",
				task: "bad result contract",
				resultContract: { type: "staged-artifact" },
			},
			ctx,
		);
		assert.equal(badContract.status, "blocked");
		assert.match(badContract.reason ?? "", /Result Contract/i);

		const authorTarget = join(projectDir, "out.txt");
		writeBundles(agentDir, {
			providers: [
				{
					id: "read-only-author-provider",
					bundle: "local-artifacts",
					capabilities: ["local-artifacts"],
					sideEffect: "isolated-write",
					tools: ["read"],
					probe: { type: "builtin", tools: ["read"] },
				},
			],
		});
		const authorOverCeiling = await callTool(
			extension,
			"subagent",
			{
				action: "start",
				role: "author",
				task: "ROLE_CHILD_BLOCKED side effect ceiling",
				target: authorTarget,
				resultContract: { target: authorTarget },
			},
			ctx,
		);
		assert.equal(authorOverCeiling.status, "blocked");
		assert.match(authorOverCeiling.reason ?? "", /Side Effect|max/i);

		writeConfig(agentDir, {
			roles: {
				scout: {
					allowedSubagents: ["ghost-role"],
					allowedResultContracts: ["made-up-contract"],
					allowedWorkspaceStrategies: ["bogus-workspace"],
					maxSideEffect: "bogus-side-effect",
				},
			},
		});
		const invalidRole = await callTool(
			extension,
			"subagent",
			{ action: "start", role: "scout", task: "ROLE_CHILD_BLOCKED invalid role config" },
			ctx,
		);
		assert.equal(invalidRole.status, "blocked");
		assert.match(invalidRole.reason ?? "", /Invalid Role Profile/i);
		assert.match(invalidRole.reason ?? "", /ghost-role|made-up-contract|bogus-workspace|bogus-side-effect/i);

		writeConfig(agentDir, {});
		writeFile(join(agentDir, "subagent", "fixtures", "probe-ext.ts"), providerExtensionSource("probe_tool", "PROBE"));
		writeFile(join(agentDir, "subagent", "resources", "probe-resource.txt"), "probe resource\n");
		writeBundles(agentDir, {
			providers: [
				{
					id: "probe-evidence-provider",
					bundle: "code-read",
					capabilities: ["code-read"],
					sideEffect: "read",
					tools: ["read"],
					extensions: ["fixtures/probe-ext.ts"],
					inputResources: ["resources/probe-resource.txt"],
					probe: { type: "builtin", tools: ["read"] },
				},
			],
		});
		const registry = await callTool(extension, "subagent", { action: "providers" }, ctx);
		const probeProvider = registry.providers.find((provider: any) => provider.id === "probe-evidence-provider");
		assert.ok(probeProvider);
		assert.equal(probeProvider.probe.passed, true);
		assert.ok(
			probeProvider.probe.evidence.some((line: string) => /extension resource present/i.test(line)),
			"Probe 必须记录已检查的 extension 资源",
		);
		assert.ok(
			probeProvider.probe.evidence.some((line: string) => /resource present/i.test(line) && line.includes("probe-resource.txt")),
			"Probe 必须记录已检查的 input resource",
		);
		writeBundles(agentDir, {});
	});

	test("每任务 retention 覆盖优先于配置默认值，并在允许策略内生效", { timeout: 60000 }, async () => {
		writeConfig(agentDir, { retention: { days: 14 } });
		writeBundles(agentDir, {});
		const projectDir = temp.dir("review-retention-project-");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		const extension = loadExtension();
		const ctx = sessionContext("retention-ctx", projectDir);
		const short = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "scout", task: "RETENTION_OVERRIDE_SHORT answer", retentionDays: 1 },
			ctx,
		);
		const long = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "scout", task: "RETENTION_OVERRIDE_LONG answer", retentionMs: 30 * 24 * 60 * 60 * 1000 },
			ctx,
		);
		assert.equal(short.status, "completed");
		assert.equal(long.status, "completed");
		ageTaskRecord(agentDir, short.taskId, 2);
		ageTaskRecord(agentDir, long.taskId, 2);
		await callTool(extension, "subagent", { action: "pin", taskId: short.taskId, pin: false }, ctx);
		const shortAfter = await callTool(extension, "subagent", { action: "status", taskId: short.taskId }, ctx);
		assert.equal(shortAfter.cleanup?.trigger, "automatic-retention", "显式 1 天覆盖应优先于配置 14 天");
		const longAfter = await callTool(extension, "subagent", { action: "status", taskId: long.taskId }, ctx);
		assert.equal(longAfter.cleanup?.trigger, undefined, "显式 30 天覆盖不应被配置默认 14 天提前清理");
		assert.equal(existsSync(taskDir(agentDir, long.taskId)!), true);
	});

	test("status/list 只读：不改写 task.json、不触发过期清理；只追加轻量审计，变更事件才触发 sweep", { timeout: 60000 }, async () => {
		writeConfig(agentDir, {});
		writeBundles(agentDir, {});
		const projectDir = temp.dir("review-readonly-project-");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		const extension = loadExtension();
		const ctx = sessionContext("readonly-ctx", projectDir);
		const card = await callTool(
			extension,
			"subagent",
			{ action: "run", role: "scout", task: "READONLY_TARGET answer directly" },
			ctx,
		);
		assert.equal(card.status, "completed");
		const dir = taskDir(agentDir, card.taskId)!;
		const taskFile = join(dir, "task.json");
		ageTaskRecord(agentDir, card.taskId, 15);
		const beforeContent = readFileSync(taskFile, "utf-8");
		const beforeMtime = statSync(taskFile).mtimeMs;

		const status = await callTool(extension, "subagent", { action: "status", taskId: card.taskId }, ctx);
		const list = await callTool(extension, "subagent", { action: "list" }, ctx);
		assert.equal(status.status, "completed");
		assert.ok(list.tasks.some((entry: any) => entry.taskId === card.taskId));
		assert.equal(status.cleanup?.trigger, undefined, "status 读取不能触发 retention 删除");
		assert.equal(existsSync(join(dir, "run")), true, "read 不能删除 Run Workspace");
		assert.equal(readFileSync(taskFile, "utf-8"), beforeContent, "read 不能改写 task.json");
		assert.equal(statSync(taskFile).mtimeMs, beforeMtime, "read 不能重写 task.json mtime");
		assert.ok(
			(contextAuditStatus(status, "status") || contextAuditStatus(status, "list")),
			"read 审计应可读取",
		);

		await callTool(extension, "subagent", { action: "start", role: "scout", task: "" }, ctx);
		const afterMutation = await callTool(extension, "subagent", { action: "status", taskId: card.taskId }, ctx);
		assert.equal(afterMutation.cleanup?.trigger, "automatic-retention");
		assert.equal(existsSync(join(dir, "run")), false);
	});

	test("Approval 请求跨 TTL 保持 pending；其他/子进程不能自批；父 UI 确认后单次消费并绑定参数", { timeout: 60000 }, async () => {
		process.env.PI_SUBAGENT_APPROVAL_TTL_MS = "40";
		try {
			writeConfig(agentDir, {});
			writeBundles(agentDir, {});
			const projectDir = temp.dir("review-approval-project-");
			writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
			const extension = loadExtension();
			const ctx = sessionContext("approval-ttl-ctx", projectDir);
			const ran = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "APPROVAL_TTL_TASK answer directly" },
				ctx,
			);
			assert.equal(ran.status, "completed");
			const pending = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: ran.taskId, runId: ran.runId },
				sessionContext("approval-ttl-no-ui", projectDir, { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			assert.equal(pending.approval?.status, "pending");
			const requestId = pending.approval.requestId;
			await new Promise((resolve) => setTimeout(resolve, 160));
			const still = await callTool(
				loadExtension(),
				"subagent",
				{ action: "await", taskId: ran.taskId, timeoutMs: 80 },
				sessionContext("approval-ttl-observer", projectDir),
			);
			assert.equal(still.status, "awaiting-approval");
			assert.equal(still.approval?.status, "pending");
			assert.equal(still.approval?.requestId, requestId, "等待超过旧 TTL 后请求仍必须存在");

			const rawApprove = await rawIpfsCall(agentDir, [
				{ method: "approve", params: { cwd: projectDir, taskId: ran.taskId, runId: ran.runId, requestId, sourceSession: "forged-process" } },
			]);
			assert.equal(rawApprove[0].ok, false);
			assert.equal(rawApprove[0].error?.code, "approval_caller_unauthorized");

			const childProbe = execFileSync(
				process.execPath,
				[
					"-e",
					[
						"const net=require('node:net');",
						`const socketPath=${JSON.stringify(join(agentDir, "subagent-supervisor", "supervisor.sock"))};`,
						"const s=net.createConnection(socketPath);",
						"s.setEncoding('utf8');",
						"let buf='';let step=0;",
						"const identity={protocol:Number(process.env.PI_SUBAGENT_PROTOCOL_VERSION||1),buildId:process.env.PI_SUBAGENT_BUILD_ID||''};",
						"const send=(m,p)=>{s.write(JSON.stringify({id:'x'+Math.random(),method:m,params:p,protocol:identity.protocol,buildId:identity.buildId,clientPid:process.pid})+'\\n')};",
						"s.on('connect',()=>{send('register-ui-grant',{cwd:process.argv[1],sourceSession:'forged-child',clientPid:process.pid,uiGrant:'a'.repeat(48)});});",
						"s.on('data',chunk=>{buf+=chunk;let i;while((i=buf.indexOf('\\n'))>=0){const line=buf.slice(0,i);buf=buf.slice(i+1);if(!line.trim())continue;const rec=JSON.parse(line);if(step===0){step=1;send('register-ui-grant',{cwd:process.argv[1],sourceSession:'forged-child',clientPid:process.pid,uiGrant:'b'.repeat(48)});}else{console.log(JSON.stringify(rec));s.end();}}});",
					].join("\n"),
					projectDir,
				],
				{
					encoding: "utf-8",
					env: {
						...process.env,
						PI_SUBAGENT_PROTOCOL_VERSION: String(currentIdentity().protocol),
						PI_SUBAGENT_BUILD_ID: currentIdentity().buildId,
					},
					timeout: 5000,
				},
			);
			const childResult = JSON.parse(childProbe.trim().split("\n").pop()!);
			assert.equal(childResult.ok, false, "独立其他进程不能用自造 grant 自批");
			assert.equal(childResult.error?.code, "approval_caller_unauthorized");

			const confirmCalls: string[] = [];
			const confirmed = await callTool(
				loadExtension(),
				"subagent_apply",
				{ action: "cleanup", taskId: ran.taskId, runId: ran.runId },
				sessionContext("approval-ttl-confirm", projectDir, {
					hasUI: true,
					onConfirm: (title) => confirmCalls.push(title),
					confirm: () => true,
				}),
			);
			assert.equal(confirmCalls.length, 1);
			assert.equal(confirmed.status, "completed");
			assert.equal(confirmed.cleanup?.status, "completed");
			assert.equal(confirmed.approval?.status, "approved");
			assert.equal(confirmed.approval?.consumed, true);
			assert.match(String(confirmed.approval?.consumptionDigest ?? ""), /^[a-f0-9]{64}$/);
			assert.equal(existsSync(dirname(ran.workspace.sessionFile)), false);

			const persisted = readFileSync(join(taskDir(agentDir, ran.taskId)!, "task.json"), "utf-8");
			assert.equal(/\bapprovalToken\b/.test(persisted), false);
			assert.match(persisted, /"consumptionDigest": "[a-f0-9]{64}"/);
		} finally {
			if (originalApprovalTtl === undefined) delete process.env.PI_SUBAGENT_APPROVAL_TTL_MS;
			else process.env.PI_SUBAGENT_APPROVAL_TTL_MS = originalApprovalTtl;
		}
	});

	test("审查结论 fail-closed：缺失/歧义输出不形成 Reviewed Commit；多个批准审查导致 Integration 歧义阻断", { timeout: 90000 }, async () => {
		writeConfig(agentDir, {});
		writeBundles(agentDir, {});
		const repo = initRepo("review-code-repo-");
		const ctx = sessionContext("review-code-ctx", repo.dir);

		const impl1 = await callTool(
			loadExtension(),
			"subagent",
			{ action: "run", role: "implementer", task: "IMPL_MALFORMED modify feature" },
			ctx,
		);
		assert.equal(impl1.status, "completed");
		const malformed = await callTool(
			loadExtension(),
			"subagent",
			{ action: "review", taskId: impl1.taskId, runId: impl1.runId, task: "REVIEW_MALFORMED review candidate" },
			ctx,
		);
		assert.equal(malformed.status, "blocked");
		assert.equal(malformed.result?.reviewedCommit, undefined);
		assert.notEqual(malformed.result?.review?.decision, "approved");

		const impl2 = await callTool(
			loadExtension(),
			"subagent",
			{ action: "run", role: "implementer", task: "IMPL_AMBIGUOUS modify feature" },
			ctx,
		);
		assert.equal(impl2.status, "completed");
		const ambiguous = await callTool(
			loadExtension(),
			"subagent",
			{ action: "review", taskId: impl2.taskId, runId: impl2.runId, task: "REVIEW_AMBIGUOUS review candidate" },
			ctx,
		);
		assert.equal(ambiguous.status, "blocked");
		assert.equal(ambiguous.result?.reviewedCommit, undefined);
		assert.equal(ambiguous.result?.review?.decision, "ambiguous");

		const impl3 = await callTool(
			loadExtension(),
			"subagent",
			{ action: "run", role: "implementer", task: "IMPL_MULTI modify feature" },
			ctx,
		);
		assert.equal(impl3.status, "completed");
		const reviewOne = await callTool(
			loadExtension(),
			"subagent",
			{ action: "review", taskId: impl3.taskId, runId: impl3.runId, task: "REVIEW_APPROVE_ONE first approval" },
			ctx,
		);
		const reviewTwo = await callTool(
			loadExtension(),
			"subagent",
			{ action: "review", taskId: impl3.taskId, runId: impl3.runId, task: "REVIEW_APPROVE_TWO second approval" },
			ctx,
		);
		assert.equal(reviewOne.status, "completed");
		assert.equal(reviewTwo.status, "completed");
		const prompts: string[] = [];
		const ambiguousIntegrate = await callTool(
			loadExtension(),
			"subagent_apply",
			{ action: "integrate", taskId: impl3.taskId, runId: impl3.runId, target: repo.baseBranch },
			sessionContext("review-integrate-ambiguous", repo.dir, {
				hasUI: true,
				onConfirm: (title) => prompts.push(title),
				confirm: () => true,
			}),
		);
		assert.equal(ambiguousIntegrate.status, "blocked");
		assert.match(ambiguousIntegrate.reason ?? "", /ambiguous|multiple approved/i);
		assert.equal(prompts.length, 0);
		assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), repo.baseCommit);

		const specific = await callTool(
			loadExtension(),
			"subagent_apply",
			{ action: "integrate", taskId: reviewOne.taskId, runId: reviewOne.runId, target: repo.baseBranch },
			sessionContext("review-integrate-specific", repo.dir, { hasUI: true, confirm: () => true }),
		);
		assert.equal(specific.status, "completed");
		assert.equal(git(repo.dir, ["rev-parse", "HEAD"]), reviewOne.result.reviewedCommit.sha);
	});

	test("awaiting-approval 保持 Supervisor 存活；取消后按低频率 idle 退出", { timeout: 45000 }, async () => {
		process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS = "250";
		const idleAgentDir = temp.dir("review-idle-agent-");
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = idleAgentDir;
			writeModelsConfig(idleAgentDir, model.baseUrl);
			writeConfig(idleAgentDir, {});
			writeBundles(idleAgentDir, {});
			const projectDir = temp.dir("review-idle-project-");
			writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
			const extension = loadExtension();
			const ctx = sessionContext("idle-ctx", projectDir);
			const ran = await callTool(
				extension,
				"subagent",
				{ action: "run", role: "scout", task: "IDLE_TASK answer directly" },
				ctx,
			);
			assert.equal(ran.status, "completed");
			const pending = await callTool(
				extension,
				"subagent_apply",
				{ action: "cleanup", taskId: ran.taskId, runId: ran.runId },
				sessionContext("idle-no-ui", projectDir, { hasUI: false }),
			);
			assert.equal(pending.status, "awaiting-approval");
			const pidPath = join(idleAgentDir, "subagent-supervisor", "supervisor.pid");
			const pid = Number(readFileSync(pidPath, "utf-8").trim());
			await new Promise((resolve) => setTimeout(resolve, 800));
			assert.equal(existsSync(pidPath), true, "awaiting-approval 必须让 Supervisor 保持存活");
			process.kill(pid, 0);
			const cancelled = await callTool(
				extension,
				"subagent",
				{ action: "cancel", taskId: ran.taskId },
				ctx,
			);
			assert.equal(cancelled.status, "cancelled");
			await waitForSupervisorStop(idleAgentDir);
			assert.equal(existsSync(pidPath), false, "无 running/awaiting-approval 后 Supervisor 应 idle 退出");
		} finally {
			stopSupervisorForCleanup(idleAgentDir);
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (originalIdleTimeout === undefined) delete process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS;
			else process.env.PI_SUBAGENT_IDLE_TIMEOUT_MS = originalIdleTimeout;
		}
	});

	test("后台完成通知长任务循环等待直至终态，且不注入父上下文", { timeout: 45000 }, async () => {
		process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS = "120";
		try {
			writeConfig(agentDir, {});
			writeBundles(agentDir, {});
			const projectDir = temp.dir("review-background-project-");
			writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
			const extension = loadExtension();
			const notifications: Array<{ message: string; type?: string }> = [];
			const ctx = sessionContext("background-ctx", projectDir, {
				hasUI: true,
				onNotify: (message, type) => notifications.push({ message, type }),
			});
			const started = await callTool(
				extension,
				"subagent",
				{ action: "start", role: "scout", task: "SLOW_BACKGROUND_TASK answer slowly" },
				ctx,
			);
			assert.ok(started.taskId);
			await waitFor(() => notifications.length > 0, 15000, "long background completion notification");
			assert.equal(notifications.length, 1);
			assert.match(notifications[0].message, new RegExp(started.taskId));
			assert.match(notifications[0].message, /completed/);
			assert.equal(extension.sendMessageCalls(), 0);
			assert.equal(extension.appendEntryCalls(), 0);
		} finally {
			if (originalBackgroundWait === undefined) delete process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS;
			else process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS = originalBackgroundWait;
		}
	});

	test("环境变量覆盖 agentDir 配置且优先级统一；unpin action 可取消 pin", { timeout: 30000 }, async () => {
		const originalTimeoutEnv = process.env.PI_SUBAGENT_RUN_TIMEOUT_MS;
		const originalRetentionEnv = process.env.PI_SUBAGENT_RETENTION_DAYS;
		const projectDir = temp.dir("review-env-project-");
		const envAgentDir = temp.dir("review-env-agent-");
		const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		try {
			process.env.PI_SUBAGENT_RUN_TIMEOUT_MS = "12345";
			process.env.PI_SUBAGENT_RETENTION_DAYS = "3";
			process.env.PI_CODING_AGENT_DIR = envAgentDir;
			writeModelsConfig(envAgentDir, model.baseUrl);
			writeConfig(envAgentDir, {
				defaults: { timeoutMs: 99999 },
				retention: { days: 14 },
			});
			writeBundles(envAgentDir, {});
			const registry = await callTool(
				loadExtension(),
				"subagent",
				{ action: "providers" },
				sessionContext("env-override-ctx", projectDir),
			);
			assert.equal(registry.config?.defaults?.timeoutMs, 12345, "环境变量必须覆盖 timeout 配置");
			assert.equal(
				registry.config?.retention?.retentionDays ?? registry.config?.retention?.days,
				3,
				"环境变量必须覆盖 retention 配置",
			);
			const pinned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "run", role: "scout", task: "UNPIN_ACTION_TASK answer", pin: true },
				sessionContext("env-unpin-run", projectDir),
			);
			assert.equal(pinned.pinned, true);
			const unpinned = await callTool(
				loadExtension(),
				"subagent",
				{ action: "unpin", taskId: pinned.taskId },
				sessionContext("env-unpin", projectDir),
			);
			assert.equal(unpinned.pinned, false);
		} finally {
			stopSupervisorForCleanup(envAgentDir);
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			writeConfig(agentDir, {});
			if (originalTimeoutEnv === undefined) delete process.env.PI_SUBAGENT_RUN_TIMEOUT_MS;
			else process.env.PI_SUBAGENT_RUN_TIMEOUT_MS = originalTimeoutEnv;
			if (originalRetentionEnv === undefined) delete process.env.PI_SUBAGENT_RETENTION_DAYS;
			else process.env.PI_SUBAGENT_RETENTION_DAYS = originalRetentionEnv;
		}
	});

	test("providerView/sessionFile 契约与 build id 覆盖 config.mjs；RPC 行组装器只有一份实现", async () => {
		writeConfig(agentDir, {});
		writeBundles(agentDir, {});
		const projectDir = temp.dir("review-contract-project-");
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
		const card = await callTool(
			loadExtension(),
			"subagent",
			{ action: "run", role: "scout", task: "CONTRACT_TASK answer directly" },
			sessionContext("contract-ctx", projectDir),
		);
		assert.equal(card.status, "completed");
		assert.ok(card.providerView?.descriptor);
		assert.equal(card.providerView.id, "builtin-code-read");
		assert.equal(card.providerDescriptor, undefined);
		assert.ok(card.workspace.sessionFile);
		assert.equal(card.result.references.includes(card.workspace.sessionFile), false);
		assert.equal((card.references ?? []).includes(card.workspace.sessionFile), false);

		const extSource = fileURLToPath(new URL("../extensions/subagent", import.meta.url));
		const copyDir = temp.dir("review-build-copy-");
		cpSync(extSource, copyDir, { recursive: true });
		const cleanEnv = { ...process.env };
		delete cleanEnv.PI_SUBAGENT_BUILD_ID;
		delete cleanEnv.PI_SUBAGENT_PROTOCOL_VERSION;
		const buildIdOf = (dir: string) => {
			const moduleUrl = pathToFileURL(join(dir, "identity.mjs")).href;
			return execFileSync(
				process.execPath,
				["--input-type=module", "-e", `import { currentIdentity } from ${JSON.stringify(moduleUrl)}; console.log(currentIdentity().buildId);`],
				{ encoding: "utf-8", env: cleanEnv },
			).trim();
		};
		const originalBuild = buildIdOf(copyDir);
		writeFileSync(join(copyDir, "config.mjs"), `${readFileSync(join(copyDir, "config.mjs"), "utf-8")}\n// build-id-change-probe\n`);
		const changedBuild = buildIdOf(copyDir);
		assert.notEqual(changedBuild, originalBuild, "config.mjs 必须进入 Supervisor build id");

		const lines: string[] = [];
		const assembler = createLineAssembler((line) => lines.push(line));
		assembler.push('{"ok":true}\n');
		assert.deepEqual(lines, ['{"ok":true}']);
	});
});

function contextAuditStatus(card: any, action: string): boolean {
	return Boolean(card?.audit?.some((entry: any) => entry.action === action));
}

function dirnameOfSession(sessionFile: string): string {
	// session file lives in <taskDir>/run/<session>.jsonl
	return dirname(dirname(sessionFile));
}
