/**
 * Ticket 11 的端到端验收：
 *
 * 通过公开 Pi 工具 seam 调用 `subagent`，验证真实本地 Supervisor、OS-local IPC
 * 与真实 Pi RPC Executor 的 Supervisor 重启恢复、Recovery Evidence 相互核验、
 * orphaned 不自动重跑、协议/构建不匹配握手与活动任务保护。
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

interface LoadedExtension {
	tools: Map<string, RegisteredTool>;
}

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const originalBuildId = process.env.PI_SUBAGENT_BUILD_ID;
const originalProtocolVersion = process.env.PI_SUBAGENT_PROTOCOL_VERSION;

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

function completionChunk(
	delta: Record<string, unknown>,
	finishReason: string | null,
	usage?: Record<string, number>,
): string {
	return sse({
		id: "chatcmpl-recovery",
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
	receivedMarkers: Set<string>;
	completedMarkers: Set<string>;
	close(): Promise<void>;
}

function markerFor(messages: any[]): string | undefined {
	const serialized = JSON.stringify(messages);
	for (const marker of [
		"RECOVER_VALID",
		"ORPHAN_DEAD",
		"ORPHAN_TAMPER",
		"ACTIVE_OLD",
		"NEW_BUILD_TASK",
	]) {
		if (serialized.includes(marker)) return marker;
	}
	return undefined;
}

async function startModelFixture(): Promise<ModelFixture> {
	const requests: any[] = [];
	const receivedMarkers = new Set<string>();
	const completedMarkers = new Set<string>();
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
			const marker = markerFor(messages);
			if (marker) receivedMarkers.add(marker);

			const sendComplete = (text: string, delayMs = 0) => {
				const write = () => {
					if (res.writableEnded || res.destroyed) return;
					res.statusCode = 200;
					res.setHeader("content-type", "text/event-stream");
					res.setHeader("cache-control", "no-cache");
					res.setHeader("connection", "keep-alive");
					res.write(completionChunk({ role: "assistant", content: "" }, null));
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
					if (marker) completedMarkers.add(marker);
				};
				if (delayMs > 0) setTimeout(write, delayMs);
				else write();
			};

			if (marker === "RECOVER_VALID") {
				sendComplete("recovered-complete fixture-alpha-42", 2200);
				return;
			}
			if (marker === "ORPHAN_DEAD" || marker === "ORPHAN_TAMPER") {
				sendComplete("orphan-fixture-complete fixture-alpha-42", 1600);
				return;
			}
			if (marker === "ACTIVE_OLD") {
				sendComplete("old-build-complete fixture-alpha-42", 2200);
				return;
			}
			sendComplete("completed-ok fixture-alpha-42");
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("failed to bind local model fixture");
	const baseUrl = `http://127.0.0.1:${address.port}/v1`;
	return {
		baseUrl,
		requests,
		receivedMarkers,
		completedMarkers,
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

function readSupervisorPid(agentDir: string): number | undefined {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	if (!existsSync(pidFile)) return undefined;
	const pid = Number(readFileSync(pidFile, "utf-8").trim());
	return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGKILL"): void {
	try {
		process.kill(-pid, signal);
	} catch {
		/* fall through */
	}
	try {
		process.kill(pid, signal);
	} catch {
		/* already gone */
	}
}

interface ProcessInfo {
	pid: number;
	ppid: number;
	pgid: number;
	args: string;
}

function listProcesses(): ProcessInfo[] {
	const output = execFileSync("ps", ["-ww", "-eo", "pid=,ppid=,pgid=,args="], { encoding: "utf-8" });
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const match = line.match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
			if (!match) return undefined;
			return {
				pid: Number(match[1]),
				ppid: Number(match[2]),
				pgid: Number(match[3]),
				args: match[4],
			};
		})
		.filter((value): value is ProcessInfo => Boolean(value));
}

function childProcessesOf(parentPid: number): ProcessInfo[] {
	return listProcesses().filter((process) => process.ppid === parentPid);
}

function requestCountForMarker(requests: any[], marker: string): number {
	return requests.filter((request) => JSON.stringify(request.messages ?? []).includes(marker)).length;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

async function waitForSupervisorStop(agentDir: string): Promise<void> {
	const pidFile = join(agentDir, "subagent-supervisor", "supervisor.pid");
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline && existsSync(pidFile)) {
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
}

function findRecoveryFile(root: string, taskId: string): string | undefined {
	const stack = [root];
	while (stack.length > 0) {
		const dir = stack.pop()!;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.isFile() && full.endsWith(join("tasks", taskId, "run", "recovery.json"))) return full;
		}
	}
	return undefined;
}

function forceKillSupervisor(agentDir: string): { pid: number; executorPid?: number } {
	const pid = readSupervisorPid(agentDir);
	assert.ok(pid, "Supervisor 应该在运行");
	const children = childProcessesOf(pid!);
	const executorPid = children[0]?.pid;
	process.kill(pid!, "SIGKILL");
	return { pid: pid!, executorPid };
}

describe("Ticket 11：Supervisor 重启、协议/构建握手与 orphaned 恢复", () => {
	let modelFixture: ModelFixture;
	let agentDir: string;
	let projectDir: string;

	before(async () => {
		modelFixture = await startModelFixture();
		agentDir = tempDir("subagent-recovery-agent-");
		projectDir = tempDir("subagent-recovery-project-");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		delete process.env.PI_SUBAGENT_BUILD_ID;
		delete process.env.PI_SUBAGENT_PROTOCOL_VERSION;
		writeModelsConfig(agentDir, modelFixture.baseUrl);
		writeFile(join(projectDir, "fixture.txt"), "fixture-alpha-42\n");
	});

	after(async () => {
		stopSupervisorForCleanup(agentDir);
		await modelFixture.close();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		if (originalBuildId === undefined) delete process.env.PI_SUBAGENT_BUILD_ID;
		else process.env.PI_SUBAGENT_BUILD_ID = originalBuildId;
		if (originalProtocolVersion === undefined) delete process.env.PI_SUBAGENT_PROTOCOL_VERSION;
		else process.env.PI_SUBAGENT_PROTOCOL_VERSION = originalProtocolVersion;
		for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
	});

	test(
		"Supervisor 重启后当 Recovery Evidence 相互验证成功时继续观察同一 running Run，不自动重跑",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-recovery-valid", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "RECOVER_VALID Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			assert.ok(started.taskId);
			assert.ok(started.runId);
			assert.ok(["running", "queued"].includes(started.status));

			await waitFor(
				() => modelFixture.receivedMarkers.has("RECOVER_VALID"),
				15000,
				"RECOVER_VALID model request",
			);
			await new Promise((resolve) => setTimeout(resolve, 350));
			const beforeRestart = forceKillSupervisor(agentDir);
			assert.ok(beforeRestart.executorPid, "重启前应有正在运行的 Pi RPC Executor");
			await waitFor(
				() => !isProcessAlive(beforeRestart.pid),
				3000,
				"old Supervisor process to die",
			);
			assert.equal(
				isProcessAlive(beforeRestart.executorPid!),
				true,
				"Supervisor 崩溃后真实 Executor 进程应继续运行",
			);

			const afterRestart = loadExtension();
			const statusCtx = sessionContext("session-recovery-status", projectDir);
			const status = await callTool(
				afterRestart,
				{ action: "status", taskId: started.taskId },
				statusCtx,
			);
			assert.equal(status.taskId, started.taskId);
			assert.equal(status.runId, started.runId);
			assert.notEqual(status.status, "orphaned", `Recovery Evidence 可核验时不能伪造 orphaned: ${status.reason}`);
			assert.ok(
				["running", "completed"].includes(status.status),
				`恢复后应继续观察同一 Run，实际 ${status.status}`,
			);
			assert.ok(
				status.validation.evidence.some((line: string) => /Recovery Evidence verified/i.test(line)),
				"恢复证据必须记录 Recovery Evidence 相互核验成功",
			);
			const newSupervisorPid = readSupervisorPid(agentDir);
			assert.ok(newSupervisorPid && newSupervisorPid !== beforeRestart.pid, "应启动新的 Supervisor 进程");

			const completed = await callTool(
				afterRestart,
				{ action: "await", taskId: started.taskId, timeoutMs: 20000 },
				statusCtx,
			);
			assert.equal(completed.status, "completed");
			assert.equal(completed.taskId, started.taskId);
			assert.equal(completed.runId, started.runId);
			assert.match(completed.result.output, /recovered-complete/);
			assert.equal(completed.workspace.cwd, projectDir);
			assert.ok(completed.workspace.sessionFile && existsSync(completed.workspace.sessionFile));
			assert.equal(
				requestCountForMarker(modelFixture.requests, "RECOVER_VALID"),
				1,
				"恢复观察不能重新提交 prompt 或自动重跑",
			);
			assert.ok(
				completed.audit.some((entry: any) => entry.action === "recovery-verified"),
				"恢复核验动作应记录在审计中",
			);
			await waitFor(
				() => !isProcessAlive(beforeRestart.executorPid!),
				5000,
				"recovered Executor to exit after completion",
			);
		},
	);

	test(
		"无法核验的 Run 进入 orphaned 且不自动重跑；只能显式 cancel 或创建新 Task Run 处理",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-orphan-dead", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "ORPHAN_DEAD Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			assert.ok(started.taskId && started.runId);
			await waitFor(
				() => modelFixture.receivedMarkers.has("ORPHAN_DEAD"),
				15000,
				"ORPHAN_DEAD model request",
			);
			await new Promise((resolve) => setTimeout(resolve, 350));
			const beforeRestart = forceKillSupervisor(agentDir);
			assert.ok(beforeRestart.executorPid, "重启前应有 Pi RPC Executor 进程");
			killProcessGroup(beforeRestart.executorPid!, "SIGKILL");
			await waitFor(
				() => !isProcessAlive(beforeRestart.pid) && !isProcessAlive(beforeRestart.executorPid!),
				5000,
				"old Supervisor and Executor to die",
			);

			const afterRestart = loadExtension();
			const statusCtx = sessionContext("session-orphan-status", projectDir);
			const orphaned = await callTool(
				afterRestart,
				{ action: "status", taskId: started.taskId },
				statusCtx,
			);
			assert.equal(orphaned.status, "orphaned");
			assert.equal(orphaned.taskId, started.taskId);
			assert.equal(orphaned.runId, started.runId);
			assert.match(orphaned.reason ?? "", /Orphaned Run|Recovery Evidence/i);
			assert.ok(
				orphaned.validation.evidence.some((line: string) => /Recovery Evidence verification failed/i.test(line)),
			);
			assert.ok(
				orphaned.nextActions.some((action: string) => /cancel|new Task Run/i.test(action)),
				"orphaned 的下一步应只提供显式 cancel 或创建新 Task Run",
			);
			assert.equal(requestCountForMarker(modelFixture.requests, "ORPHAN_DEAD"), 1);

			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.equal(
				requestCountForMarker(modelFixture.requests, "ORPHAN_DEAD"),
				1,
				"orphaned Run 不能自动重跑",
			);
			const stillOrphaned = await callTool(
				afterRestart,
				{ action: "status", taskId: started.taskId },
				statusCtx,
			);
			assert.equal(stillOrphaned.status, "orphaned");

			const resumeRejected = await callTool(
				afterRestart,
				{ action: "resume", taskId: started.taskId },
				statusCtx,
			);
			assert.equal(resumeRejected.status, "orphaned");
			assert.match(resumeRejected.reason ?? "", /cannot resume/i);

			const cancelled = await callTool(
				afterRestart,
				{ action: "cancel", taskId: started.taskId },
				statusCtx,
			);
			assert.equal(cancelled.status, "cancelled");
			assert.equal(cancelled.taskId, started.taskId);
			assert.equal(cancelled.runId, started.runId);
			assert.ok(
				cancelled.validation.evidence.some((line: string) => /orphaned Task Run/i.test(line)),
			);
			assert.ok(
				cancelled.audit.some((entry: any) => entry.action === "cancel" && entry.sessionId === "session-orphan-status"),
			);

			const redone = await callTool(
				afterRestart,
				{
					action: "start",
					role: "scout",
					task: "ORPHAN_DEAD Read fixture.txt and report its exact contents.",
				},
				statusCtx,
			);
			assert.notEqual(redone.taskId, started.taskId);
			assert.notEqual(redone.runId, started.runId);
			const redoneCompleted = await callTool(
				afterRestart,
				{ action: "await", taskId: redone.taskId, timeoutMs: 15000 },
				statusCtx,
			);
			assert.equal(redoneCompleted.status, "completed");
			assert.match(redoneCompleted.result.output, /orphan-fixture-complete/);
			assert.equal(requestCountForMarker(modelFixture.requests, "ORPHAN_DEAD"), 2);
		},
	);

	test(
		"Recovery Evidence 相互矛盾时即使 Executor 仍存活也标为 orphaned，不按 PID 猜测终止",
		{ timeout: 45000 },
		async () => {
			const extension = loadExtension();
			const ctx = sessionContext("session-orphan-tamper", projectDir);
			const started = await callTool(
				extension,
				{
					action: "start",
					role: "scout",
					task: "ORPHAN_TAMPER Read fixture.txt and report its exact contents.",
				},
				ctx,
			);
			await waitFor(
				() => modelFixture.receivedMarkers.has("ORPHAN_TAMPER"),
				15000,
				"ORPHAN_TAMPER model request",
			);
			await new Promise((resolve) => setTimeout(resolve, 350));
			const beforeRestart = forceKillSupervisor(agentDir);
			const executorPid = beforeRestart.executorPid!;
			await waitFor(() => !isProcessAlive(beforeRestart.pid), 3000, "old Supervisor to die");
			try {
				assert.ok(executorPid && isProcessAlive(executorPid));
				const recoveryFile = findRecoveryFile(join(agentDir, "subagent-supervisor"), started.taskId);
				assert.ok(recoveryFile, "应持久化 Recovery Evidence 文件");
				const recovery = JSON.parse(readFileSync(recoveryFile!, "utf-8"));
				recovery.heartbeat.logSha256 = "0".repeat(64);
				writeFileSync(recoveryFile!, JSON.stringify(recovery, null, 2));

				const afterRestart = loadExtension();
				const statusCtx = sessionContext("session-orphan-tamper-status", projectDir);
				const orphaned = await callTool(
					afterRestart,
					{ action: "status", taskId: started.taskId },
					statusCtx,
				);
				assert.equal(orphaned.status, "orphaned", `status=${orphaned.status} reason=${orphaned.reason}`);
				assert.match(orphaned.reason ?? "", /heartbeat and event log evidence disagree/i);
				assert.equal(
					isProcessAlive(executorPid),
					true,
					"无法核验时不能凭 PID 猜测并静默杀死仍存活的进程",
				);
				assert.equal(requestCountForMarker(modelFixture.requests, "ORPHAN_TAMPER"), 1);
				await new Promise((resolve) => setTimeout(resolve, 300));
				assert.equal(requestCountForMarker(modelFixture.requests, "ORPHAN_TAMPER"), 1);
			} finally {
				if (executorPid && isProcessAlive(executorPid)) killProcessGroup(executorPid, "SIGKILL");
			}
		},
	);

	test(
		"协议/构建不匹配时活动任务不被静默终止且拒绝新任务；无活动任务时自动替换为当前 Supervisor",
		{ timeout: 60000 },
		async () => {
			process.env.PI_SUBAGENT_BUILD_ID = "fixture-build-old";
			process.env.PI_SUBAGENT_PROTOCOL_VERSION = "1";
			try {
				const extension = loadExtension();
				const ctx = sessionContext("session-mismatch", projectDir);
				const oldTask = await callTool(
					extension,
					{
						action: "start",
						role: "scout",
						task: "ACTIVE_OLD Read fixture.txt and report its exact contents.",
					},
					ctx,
				);
				assert.ok(["running", "queued"].includes(oldTask.status));
				await waitFor(
					() => modelFixture.receivedMarkers.has("ACTIVE_OLD"),
					15000,
					"ACTIVE_OLD model request",
				);
				const oldSupervisorPid = readSupervisorPid(agentDir)!;
				assert.ok(oldSupervisorPid);
				const oldExecutor = childProcessesOf(oldSupervisorPid)[0];
				assert.ok(oldExecutor, "旧 Supervisor 应有活动 Pi RPC Executor");

				process.env.PI_SUBAGENT_BUILD_ID = "fixture-build-new";
				process.env.PI_SUBAGENT_PROTOCOL_VERSION = "2";
				const rejected = await callTool(
					extension,
					{
						action: "start",
						role: "scout",
						task: "NEW_BUILD_SHOULD_NOT_RUN",
					},
					ctx,
				);
				assert.equal(rejected.status, "blocked");
				assert.match(rejected.reason ?? "", /protocol\/build mismatch/i);
				assert.match(rejected.reason ?? "", /active Task Runs|not terminated/i);
				assert.equal(requestCountForMarker(modelFixture.requests, "NEW_BUILD_SHOULD_NOT_RUN"), 0);
				assert.equal(isProcessAlive(oldSupervisorPid), true, "有活动任务时旧 Supervisor 不能被静默终止");
				assert.equal(isProcessAlive(oldExecutor.pid), true, "活动 Executor 不能被静默终止");

				await waitFor(
					() => modelFixture.completedMarkers.has("ACTIVE_OLD"),
					15000,
					"ACTIVE_OLD model completion",
				);
				let oldTaskAfter: any;
				let sawMismatch = false;
				const deadline = Date.now() + 15000;
				while (Date.now() < deadline) {
					const listed = await callTool(extension, { action: "list" }, ctx);
					if (typeof listed.reason === "string" && /protocol\/build mismatch/i.test(listed.reason)) {
						sawMismatch = true;
					}
					oldTaskAfter = listed.tasks?.find((task: any) => task.taskId === oldTask.taskId);
					if (oldTaskAfter) break;
					await new Promise((resolve) => setTimeout(resolve, 100));
				}
				assert.ok(oldTaskAfter, "活动任务完成后应能通过新 Supervisor 读取既有持久结果");
				assert.equal(oldTaskAfter.status, "completed");
				assert.match(oldTaskAfter.result.output, /old-build-complete/);
				assert.equal(sawMismatch, true, "旧 Supervisor 活动期间应从公开工具边界返回不匹配原因");
				assert.equal(requestCountForMarker(modelFixture.requests, "ACTIVE_OLD"), 1);

				const newSupervisorPid = readSupervisorPid(agentDir)!;
				assert.ok(newSupervisorPid && newSupervisorPid !== oldSupervisorPid, "无活动任务后应自动替换 Supervisor");
				await waitFor(() => !isProcessAlive(oldSupervisorPid), 3000, "old Supervisor to exit after idle replacement");

				const newTask = await callTool(
					extension,
					{
						action: "run",
						role: "scout",
						task: "NEW_BUILD_TASK Read fixture.txt and report its exact contents.",
					},
					ctx,
				);
				assert.equal(newTask.status, "completed");
				assert.match(newTask.result.output, /completed-ok/);
				assert.equal(requestCountForMarker(modelFixture.requests, "NEW_BUILD_TASK"), 1);
				assert.equal(readSupervisorPid(agentDir), newSupervisorPid);
			} finally {
				if (originalBuildId === undefined) delete process.env.PI_SUBAGENT_BUILD_ID;
				else process.env.PI_SUBAGENT_BUILD_ID = originalBuildId;
				if (originalProtocolVersion === undefined) delete process.env.PI_SUBAGENT_PROTOCOL_VERSION;
				else process.env.PI_SUBAGENT_PROTOCOL_VERSION = originalProtocolVersion;
			}
		},
	);
});
