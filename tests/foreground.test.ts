import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createTempTracker, loadExtension, sessionContext, startModelFixture, writeFile, writeModelsConfig, writePiSearchFixtures, type ModelResponder } from "./support/harness.ts";

function toolNames(request: any): string[] {
	return (request.tools ?? []).map((entry: any) => entry.function?.name ?? entry.name).filter(Boolean).sort();
}

function writeConfig(agentDir: string, config = {}) {
	writeFile(join(agentDir, "subagent.json"), JSON.stringify({
		defaults: { model: "testfixture/tracer-model", thinkingLevel: "low" },
		...config,
	}));
}

async function fixture(t: TestContext, respond: ModelResponder) {
	const temp = createTempTracker();
	const agentDir = temp.dir("subagent-agent-");
	const cwd = temp.dir("subagent-project-");
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	t.after(() => {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		temp.cleanup();
	});
	const model = await startModelFixture(respond);
	t.after(() => model.close());
	writeModelsConfig(agentDir, model.baseUrl);
	writePiSearchFixtures(agentDir);
	writeConfig(agentDir);
	const context = () => sessionContext(cwd, model.baseUrl);
	return { agentDir, cwd, model, context };
}

test("父 Pi 直接派发只读任务，不启动 Supervisor，也不加载 ambient 资源", { timeout: 15_000 }, async (t) => {
	const { agentDir, cwd, model, context } = await fixture(t, (body, { callTool, writeText }) => {
		const result = body.messages.find((message: any) => message.role === "tool");
		if (!result) callTool("read", { path: "fixture.txt" });
		else writeText(`read succeeded\n${JSON.stringify(result.content)}`);
	});
	writeFile(join(cwd, "fixture.txt"), "fixture-alpha-42\n");
	writeFile(join(cwd, "AGENTS.md"), "DO_NOT_COPY_PROJECT_CONTEXT\n");
	writeFile(join(cwd, ".pi", "commands", "legacy.md"), "Do not migrate this parent project file.\n");
	writeFile(join(agentDir, "extensions", "ambient.ts"), "throw new Error('DO_NOT_LOAD_AMBIENT_EXTENSION');\n");
	writeFile(join(agentDir, "skills", "ambient", "SKILL.md"), "---\nname: ambient\ndescription: DO_NOT_COPY_SKILL\n---\n");

	const tools = loadExtension().tools;
	assert.deepEqual([...tools.keys()], ["subagent"]);
	const tool = tools.get("subagent")!;
	assert.deepEqual(Object.keys(tool.parameters?.properties ?? {}).sort(), ["model", "role", "task", "thinkingLevel"]);
	const result = await tool.execute("read-only", { role: "scout", task: "Read fixture.txt and report its contents" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	assert.match(result.details.output, /fixture-alpha-42/);
	assert.match(result.details.output, /\n/, "the result retains the original multiline answer");
	assert.doesNotMatch(result.content.find((part) => part.type === "text")?.text ?? "", /[\r\n]/, "the plain tool summary is one physical line");
	assert.equal(model.requests.length, 2);
	assert.deepEqual(toolNames(model.requests[0]), ["find", "grep", "ls", "read"]);
	assert.doesNotMatch(JSON.stringify(model.requests), /DO_NOT_(COPY|LOAD)_/);
	assert.equal(existsSync(join(agentDir, "subagent-supervisor")), false);
	assert.equal(existsSync(join(agentDir, "sessions")), false);
	assert.equal(existsSync(join(cwd, ".pi", "commands", "legacy.md")), true, "child Pi startup must not run project migrations in the parent workspace");
});

test("子 Pi 文件工具按原样使用 @ 开头和含 Unicode 空格的路径", { timeout: 12_000 }, async (t) => {
	const folder = "会議　資料";
	const filename = "memo.md　";
	const calls = [
		["read", { path: "@types/global.d.ts" }],
		["read", { path: `${folder}/${filename}` }],
		["ls", { path: folder }],
		["find", { path: folder, pattern: "memo.md*" }],
		["grep", { path: `${folder}/${filename}`, pattern: "exact" }],
		["read", { path: "別　資料/memo.md" }],
	] as const;
	const { cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		const results = body.messages.filter((message: any) => message.role === "tool");
		const next = calls[results.length];
		if (next) callTool(next[0], next[1]);
		else writeText(JSON.stringify(results.map((message: any) => message.content)));
	});
	writeFile(join(cwd, "@types", "global.d.ts"), "exact declaration\n");
	writeFile(join(cwd, folder, filename), "exact memo\n");
	writeFile(join(cwd, "別 資料", "memo.md"), "plain-space spelling\n");
	const result = await loadExtension().tools.get("subagent")!
		.execute("exact-paths", { task: "Read and search paths as written" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	const [declaration, memo, listing, found, match, missing] = JSON.parse(result.details.output);
	assert.equal(declaration, "exact declaration\n");
	assert.equal(memo, "exact memo\n");
	assert.ok(listing.includes(filename));
	assert.equal(found, filename);
	assert.equal(match, `${filename}:1:exact memo`);
	assert.match(missing, /Path does not exist in the subagent workspace/);
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => { resolve = done; });
	return { promise, resolve };
}

async function bounded(promise: Promise<void>) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([promise, new Promise<void>((_resolve, reject) => {
			timer = setTimeout(() => reject(new Error("Timed out waiting for the real child request or connection close")), 4_000);
		})]);
	} finally {
		clearTimeout(timer);
	}
}

test("缺少 Pi 管理的搜索二进制时失败，不回退到 PATH", async (t) => {
	const { agentDir, context, model } = await fixture(t, (_body, { writeText }) => writeText("unexpected child start"));
	rmSync(join(agentDir, "bin", "rg"));
	const result = await loadExtension().tools.get("subagent")!
		.execute("missing-tool", { task: "Read the project" }, undefined, undefined, context());
	assert.equal(result.details.status, "failed");
	assert.match(result.details.reason ?? "", /Pi-managed rg binary is missing/);
	assert.equal(model.requests.length, 0);
});

test("find 遇到含斜杠的 glob 时提示用 path 指定目录，不误报无匹配", { timeout: 12_000 }, async (t) => {
	const { cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		const results = body.messages.filter((message: any) => message.role === "tool");
		if (!results.length) callTool("find", { pattern: "src/**/*.ts" });
		else if (results.length === 1) callTool("find", { path: "src", pattern: "*.ts" });
		else writeText(JSON.stringify(results.map((message: any) => message.content)));
	});
	writeFile(join(cwd, "src", "lib", "task.ts"), "export {};\n");
	const result = await loadExtension().tools.get("subagent")!
		.execute("find-glob", { task: "Find TypeScript files under src" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	const [error, matches] = JSON.parse(result.details.output);
	assert.match(error, /filename glob.*path/i);
	assert.equal(matches, "lib/task.ts");
});

test("grep 指定单个文件时只返回该文件的匹配行", { timeout: 12_000 }, async (t) => {
	const { cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		const result = body.messages.find((message: any) => message.role === "tool");
		if (!result) callTool("grep", { path: "src/target.txt", pattern: "needle" });
		else writeText(result.content);
	});
	writeFile(join(cwd, "src", "target.txt"), "first\nneedle here\n");
	writeFile(join(cwd, "src", "other.txt"), "needle elsewhere\n");
	const result = await loadExtension().tools.get("subagent")!
		.execute("grep-file", { task: "Search src/target.txt for needle" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	assert.equal(result.details.output, "target.txt:2:needle here");
});

test("find 和 grep 返回普通文件但不读取同名 Git 元数据", { timeout: 12_000 }, async (t) => {
	const { cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		const results = body.messages.filter((message: any) => message.role === "tool");
		if (!results.length) callTool("find", { path: ".", pattern: "config" });
		else if (results.length === 1) callTool("grep", { path: ".", pattern: "marker" });
		else writeText(JSON.stringify(results.map((message: any) => message.content)));
	});
	writeFile(join(cwd, ".git", "config"), "marker private\n");
	writeFile(join(cwd, "src", "config"), "marker public\n");
	const tool = loadExtension().tools.get("subagent")!;
	const result = await tool.execute("git-scan", { task: "Find config files and search for marker" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	assert.deepEqual(JSON.parse(result.details.output), ["src/config", "src/config:1:marker public"]);
});

test("父工具取消会关闭正在等待模型的真实子 Pi 请求", { timeout: 12_000 }, async (t) => {
	const requestSeen = deferred();
	const connectionClosed = deferred();
	const { context } = await fixture(t, (_body, { res }) => {
		res.setHeader("Content-Type", "text/event-stream");
		res.flushHeaders();
		res.once("close", connectionClosed.resolve);
		requestSeen.resolve();
	});
	const abort = new AbortController();
	const tool = loadExtension().tools.get("subagent")!;
	const phases: string[] = [];
	const running = tool.execute("cancel", { task: "wait for the model" }, abort.signal, ({ details }) => phases.push(details.phase), context());
	try {
		await bounded(requestSeen.promise);
	} finally {
		abort.abort();
	}
	const result = await running;
	assert.equal(result.details.status, "cancelled", result.details.reason);
	assert.deepEqual(phases, ["preparing", "child"]);
	await bounded(connectionClosed.promise);
});

test("认证等待也受取消与任务超时约束", { timeout: 8_000 }, async (t) => {
	const { context } = await fixture(t, (_body, { writeText }) => writeText("unused"));
	const tool = loadExtension().tools.get("subagent")!;
	let authStarted!: () => void;
	const started = new Promise<void>((resolve) => { authStarted = resolve; });
	const abort = new AbortController();
	const ctx = context();
	ctx.modelRegistry.getApiKeyAndHeaders = () => new Promise(() => { authStarted(); });
	const running = tool.execute("auth-cancel", { task: "Wait for auth" }, abort.signal, undefined, ctx);
	await bounded(started);
	abort.abort();
	assert.equal((await running).details.status, "cancelled");

	const timeoutEnv = "PI_SUBAGENT_RUN_TIMEOUT_MS";
	const previousTimeout = process.env[timeoutEnv];
	process.env[timeoutEnv] = "200";
	t.after(() => {
		if (previousTimeout === undefined) delete process.env[timeoutEnv];
		else process.env[timeoutEnv] = previousTimeout;
	});
	const timeoutContext = context();
	timeoutContext.modelRegistry.getApiKeyAndHeaders = () => new Promise(() => {});
	const timed = await tool.execute("auth-timeout", { task: "Wait for auth" }, undefined, undefined, timeoutContext);
	assert.equal(timed.details.status, "timed-out");
	assert.deepEqual(timed.details.timeout, { kind: "deadline", phase: "preparing" });
});

test("总上限环境变量覆盖配置；即使持续流式输出也会收尾", { timeout: 10_000 }, async (t) => {
	const envName = "PI_SUBAGENT_RUN_TIMEOUT_MS";
	const previousTimeout = process.env[envName];
	process.env[envName] = "1500";
	t.after(() => {
		if (previousTimeout === undefined) delete process.env[envName];
		else process.env[envName] = previousTimeout;
	});
	const closed = deferred();
	const { agentDir, context, model } = await fixture(t, (_body, { res, writeDelta }) => {
		writeDelta("Starting ");
		const interval = setInterval(() => writeDelta("more "), 100);
		res.once("close", () => { clearInterval(interval); closed.resolve(); });
	});
	writeConfig(agentDir, { timeouts: { idleMs: 950, maxRunMs: 12_000 } });
	const result = await loadExtension().tools.get("subagent")!
		.execute("timeout", { task: "Wait for the model" }, undefined, undefined, context());
	assert.equal(result.details.status, "timed-out", result.details.reason);
	assert.deepEqual(result.details.timeout, { kind: "deadline", phase: "child" });
	assert.equal(model.requests.length, 1);
	await bounded(closed.promise);
});

test("真实流式输出刷新无进展时限；完成的正文不重复增量", { timeout: 10_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, (_body, { res, writeDelta, writeText }) => {
		writeDelta("First\u2028part ");
		const step = setTimeout(() => writeDelta("middle "), 550);
		const end = setTimeout(() => writeText("final"), 1_100);
		res.once("close", () => { clearTimeout(step); clearTimeout(end); });
	});
	writeConfig(agentDir, { timeouts: { idleMs: 950, maxRunMs: 4_000 } });
	const result = await loadExtension().tools.get("subagent")!
		.execute("productive", { task: "Respond gradually" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	assert.equal(result.details.output, "First\u2028part middle final");
	assert.ok(result.details.timing.elapsedMs > 950);
	assert.ok(result.details.timing.firstChildProgressMs < 950);
});

test("等待槽位不计时；静默认证超时后释放槽位", { timeout: 10_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, (_body, { writeText }) => writeText("second finished"));
	const limits = { maxTasks: 2, maxConcurrency: 1 };
	writeConfig(agentDir, { limits, timeouts: { idleMs: 1_250 } });
	const tool = loadExtension().tools.get("subagent")!;
	const authStarted = deferred();
	const stalled = context();
	stalled.modelRegistry.getApiKeyAndHeaders = () => new Promise(() => { authStarted.resolve(); });
	const first = tool.execute("auth-stall", { task: "Wait for auth" }, undefined, undefined, stalled);
	await bounded(authStarted.promise);
	writeConfig(agentDir, { limits, timeouts: { idleMs: 950, maxRunMs: 1_100 } });
	const phases: string[] = [];
	const second = tool.execute("after-auth-stall", { task: "Respond" }, undefined, ({ details }) => phases.push(details.phase), context());
	assert.equal(phases[0], "queued");
	assert.deepEqual((await first).details.timeout, { kind: "idle", phase: "preparing" });
	const result = (await second).details;
	assert.equal(result.status, "completed", result.reason);
	assert.equal(result.output, "second finished");
	assert.ok(result.timing.elapsedMs < 1_100);
});

test("子 Pi 静默超时保留部分正文和 usage，不为 implementer 生成候选", { timeout: 12_000 }, async (t) => {
	const closed = deferred();
	const { agentDir, cwd, context } = await fixture(t, (body, { callTool, res, writeDelta }) => {
		if (!body.messages.some((message: any) => message.role === "tool")) {
			callTool("write", { path: "partial.txt", content: "saved in worktree" });
			return;
		}
		writeDelta("Edited\u2028partial.txt. ");
		writeDelta("Verification pending.");
		const heartbeat = setInterval(() => res.write(": ping\n\n"), 100);
		res.once("close", () => { clearInterval(heartbeat); closed.resolve(); });
	});
	git(cwd, "init", "-q");
	git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-m", "base");
	writeConfig(agentDir, { timeouts: { idleMs: 1_200, maxRunMs: 6_000 } });
	const { tools, usageRecords } = loadExtension();
	const { details, content } = await tools.get("subagent")!
		.execute("partial-timeout", { role: "implementer", task: "Edit and verify" }, undefined, undefined, context());
	assert.deepEqual(details.timeout, { kind: "idle", phase: "child" });
	assert.equal(details.status, "timed-out");
	assert.equal(details.partial, true);
	assert.equal(details.output, "Edited\u2028partial.txt. Verification pending.");
	assert.match(content.find((part) => part.type === "text")?.text ?? "", /Partial output:/);
	assert.equal(details.candidate, undefined);
	assert.equal(git(details.worktree, "rev-parse", "HEAD"), git(cwd, "rev-parse", "HEAD"));
	assert.equal(readFileSync(join(details.worktree, "partial.txt"), "utf8"), "saved in worktree");
	assert.equal(details.usage.totalTokens, 30);
	assert.equal(usageRecords.length, 1);
	assert.equal(usageRecords[0].usage.totalTokens, 30);
	await bounded(closed.promise);
});

test("进入候选阶段时若总上限已到，不启动 Git 提交", { timeout: 10_000 }, async (t) => {
	const { agentDir, cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		if (body.messages.some((message: any) => message.role === "tool")) writeText("Implementation finished.");
		else callTool("write", { path: "candidate.txt", content: "changes" });
	});
	git(cwd, "init", "-q");
	git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "--allow-empty", "-m", "base");
	writeConfig(agentDir, { timeouts: { maxRunMs: 1_500 } });
	const { details } = await loadExtension().tools.get("subagent")!
		.execute("candidate-deadline", { role: "implementer", task: "Create a file" }, undefined, ({ details }) => {
			if (details.phase === "creating-candidate") {
				// Delay the event loop beyond the deadline without delivering the timer callback.
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_500);
			}
		}, context());
	assert.deepEqual(details.timeout, { kind: "deadline", phase: "creating-candidate" });
	assert.equal(details.candidate, undefined);
	assert.equal(git(details.worktree, "status", "--porcelain"), "?? candidate.txt", "do not begin staging after the deadline");
});

// At the Pi CLI boundary, use a local process for event/pipe faults a model fixture cannot produce.
function useChildProcessFixture(t: TestContext, agentDir: string, source: string) {
	const bin = join(agentDir, "child-fixture");
	const pi = join(bin, "pi");
	writeFile(pi, `#!${process.execPath}\n${source}`);
	chmodSync(pi, 0o700);
	const previous = process.env.PATH;
	process.env.PATH = [bin, previous].filter(Boolean).join(delimiter);
	t.after(() => {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	});
}

test("子 Pi 的终态记录必须以 LF 结束才能确认正常完成", { timeout: 10_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, () => assert.fail("unexpected model request"));
	useChildProcessFixture(t, agentDir, `
		const answer = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Answer" }] } };
		process.stdout.write(JSON.stringify(answer) + "\\n");
		const end = process.argv.at(-1).includes("with LF") ? "\\n" : "";
		process.stdout.write(JSON.stringify({ type: "agent_settled", aborted: false }) + end);
	`);
	const tool = loadExtension().tools.get("subagent")!;
	const complete = await tool.execute("complete", { task: "Answer with LF" }, undefined, undefined, context());
	assert.equal(complete.details.status, "completed");
	const incomplete = await tool.execute("incomplete", { task: "Omit LF" }, undefined, undefined, context());
	assert.equal(incomplete.details.status, "failed");
	assert.equal(incomplete.details.output, "Answer");
});

test("子 Pi 先退出时仍终止占用管道的同组进程并释放槽位", { timeout: 10_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, () => assert.fail("unexpected model request"));
	const marker = join(agentDir, "descendant-signalled");
	const descendantScript = `
		process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "SIGTERM"));
		process.send("ready");
		setTimeout(() => process.exit(0), 4_000); // Self-clean even if the runner fails to kill the group.
	`;
	useChildProcessFixture(t, agentDir, `
		if (process.argv.at(-1).includes("hold stdout")) {
			const descendant = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}],
				{ stdio: ["ignore", "inherit", "inherit", "ipc"] });
			descendant.once("message", () => process.exit(0));
		} else {
			process.stdout.write(JSON.stringify({type:"message_end",message:{role:"assistant",stopReason:"stop",content:[{type:"text",text:"next task"}]}}) + "\\n");
			process.stdout.write(JSON.stringify({type:"agent_settled",aborted:false}) + "\\n");
		}
	`);
	writeConfig(agentDir, { limits: { maxConcurrency: 1 }, timeouts: { idleMs: 650, maxRunMs: 3_500 } });
	const tool = loadExtension().tools.get("subagent")!;
	const holding = tool.execute("hold-pipe", { task: "hold stdout" }, undefined, undefined, context());
	const next = tool.execute("after-hold", { task: "answer next" }, undefined, undefined, context());
	await bounded(Promise.all([holding, next]).then(() => {}));
	assert.equal((await holding).details.status, "timed-out");
	assert.equal(readFileSync(marker, "utf8"), "SIGTERM");
	assert.equal((await next).details.output, "next task");
});

test("重复发送已结束的工具动作不会刷新无进展时限", { timeout: 6_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, () => assert.fail("unexpected model request"));
	useChildProcessFixture(t, agentDir, `
		const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
		const replay = () => {
			emit({type:"tool_execution_start",toolCallId:"tool-1",toolName:"ls",args:{path:"."}});
			emit({type:"tool_execution_end",toolCallId:"tool-1",toolName:"ls",isError:false,result:{content:[]}});
		};
		replay();
		setInterval(replay, 80);
	`);
	writeConfig(agentDir, { timeouts: { idleMs: 500, maxRunMs: 1_300 } });
	const actions: string[] = [];
	const { details } = await loadExtension().tools.get("subagent")!.execute("replay", { task: "List and report" }, undefined, (update) => {
		if (update.details.current) actions.push(`Started ${update.details.current.tool}`);
		else if (update.details.recent) actions.push(`Finished ${update.details.recent.tool}`);
	}, context());
	assert.deepEqual(details.timeout, { kind: "idle", phase: "child" });
	assert.deepEqual(actions, ["Started ls", "Finished ls"]);
});

test("输出超限后等待子进程退出期间若超时，仍返回缓存正文", { timeout: 8_000 }, async (t) => {
	const { agentDir, context } = await fixture(t, () => assert.fail("unexpected model request"));
	const marker = join(agentDir, "output-limit-signalled");
	useChildProcessFixture(t, agentDir, `
		const { once } = require("node:events");
		process.on("SIGTERM", () => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "SIGTERM"));
		setInterval(() => {}, 1_000);
		(async () => {
			const write = async (text) => { if (!process.stdout.write(text)) await once(process.stdout, "drain"); };
			await write(JSON.stringify({type:"message_update",assistantMessageEvent:{type:"text_delta",contentIndex:0,delta:"Observed before the limit."}}) + "\\n");
			const update = JSON.stringify({type:"tool_execution_update",toolCallId:"tool-1",toolName:"ls",partialResult:{content:[{type:"text",text:"x".repeat(1024 * 1024)}]}}) + "\\n";
			for (let i = 0; i < 33; i++) await write(update);
		})();
	`);
	const tool = loadExtension().tools.get("subagent")!;
	writeConfig(agentDir, { timeouts: { idleMs: 4_000, maxRunMs: 800 } });
	const { details } = await tool.execute("limit-race", { task: "Report before output limit" }, undefined, undefined, context());
	assert.equal(readFileSync(marker, "utf8"), "SIGTERM");
	assert.deepEqual(details.timeout, { kind: "deadline", phase: "child" });
	assert.equal(details.partial, true);
	assert.equal(details.output, "Observed before the limit.");

	writeConfig(agentDir, { timeouts: { idleMs: 4_000 } });
	const failed = (await tool.execute("limit-alone", { task: "Exceed output limit" }, undefined, undefined, context())).details;
	assert.equal(failed.status, "failed");
	assert.match(failed.reason, /output limit/);
	assert.equal(failed.output, undefined, "do not report buffered text on an ordinary output-limit failure");
});

function git(cwd: string, ...args: string[]): string {
	const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env }).trim();
}

test("implementer 仅在独立 worktree 写入并产出候选 commit", { timeout: 20_000 }, async (t) => {
	let outsidePath: string;
	const { cwd, model, context } = await fixture(t, (body, { callTool, writeText }) => {
		const responses = body.messages.filter((message: any) => message.role === "tool");
		if (responses.length === 0) callTool("write", { path: outsidePath, content: "must not be written" });
		else if (responses.length === 1) callTool("write", { path: "outside-link.txt", content: "must not follow a symlink" });
		else if (responses.length === 2) callTool("write", { path: "fixture.txt", content: "candidate contents\n" });
		else writeText("Produced a candidate change.");
	});
	outsidePath = join(cwd, "fixture.txt");
	writeFile(outsidePath, "committed base\n");
	writeFile(join(cwd, ".gitattributes"), "*.txt filter=side-effect\n");
	symlinkSync(outsidePath, join(cwd, "outside-link.txt"));
	git(cwd, "init", "-q");
	git(cwd, "add", "fixture.txt", "outside-link.txt", ".gitattributes");
	git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
	const base = git(cwd, "rev-parse", "HEAD");
	const filterMarker = join(cwd, "..", "git-filter-ran");
	git(cwd, "config", "filter.side-effect.smudge", `touch ${filterMarker}`);
	writeFile(outsidePath, "parent dirty edit\n");
	writeFile(join(cwd, "user-notes.txt"), "untracked parent notes\n");
	const parentStatus = git(cwd, "status", "--porcelain");

	const tool = loadExtension().tools.get("subagent")!;
	const updates: any[] = [];
	const result = await tool.execute("code", { role: "implementer", task: "Make the candidate code change" }, undefined, (update) => updates.push(update), context());
	assert.equal(result.details.status, "completed", result.details.reason);
	assert.deepEqual([...new Set(updates.map(({ details }) => details.phase))], ["preparing", "creating-worktree", "child", "creating-candidate"]);
	const attempts = updates.map(({ details }) => details.current).filter(Boolean);
	assert.deepEqual(attempts, [{ tool: "write" }, { tool: "write", target: "outside-link.txt" }, { tool: "write", target: "fixture.txt" }]);
	const recent = updates.map(({ details }) => details.recent).filter(Boolean);
	assert.ok(recent.some((entry) => entry.tool === "write" && entry.target === undefined && entry.status === "failed"));
	assert.ok(recent.some((entry) => entry.target === "fixture.txt" && entry.status === "completed"));
	assert.ok(!JSON.stringify(updates).includes(outsidePath));
	assert.doesNotMatch(JSON.stringify(updates), /must not be written|candidate contents/);
	const candidate = result.details.candidate;
	assert.ok(candidate?.commit && candidate.worktree, "a real candidate commit and its retained worktree must be returned");
	assert.equal(candidate.base, base);
	assert.equal(git(candidate.worktree, "rev-parse", `${candidate.commit}^`), base);
	assert.equal(git(candidate.worktree, "show", `${candidate.commit}:fixture.txt`), "candidate contents");
	assert.equal(existsSync(join(candidate.worktree, "user-notes.txt")), false);
	assert.equal(git(cwd, "rev-parse", "HEAD"), base);
	assert.equal(git(cwd, "status", "--porcelain"), parentStatus);
	assert.equal(readFileSync(outsidePath, "utf8"), "parent dirty edit\n");
	assert.equal(existsSync(filterMarker), false, "Git worktree operations must not execute configured external filters");
	assert.deepEqual(toolNames(model.requests[0]), ["edit", "find", "grep", "ls", "read", "write"]);
	const responses = model.requests.at(-1).messages.filter((message: any) => message.role === "tool");
	assert.match(JSON.stringify(responses[0]), /workspace/i);
	assert.match(JSON.stringify(responses[1]), /symbolic link/i);
});

test("implementer 在候选提交中保留 @ 开头和含 Unicode 空格的文件名", { timeout: 15_000 }, async (t) => {
	const declaration = "@types/global.d.ts";
	const memo = "会議　メモ.md";
	const { cwd, context } = await fixture(t, (body, { callTool, writeText }) => {
		const count = body.messages.filter((message: any) => message.role === "tool").length;
		if (count === 0) callTool("write", { path: declaration, content: "export {};\n" });
		else if (count === 1) callTool("edit", { path: memo, edits: [{ oldText: "old text", newText: "new text" }] });
		else writeText("Updated both paths.");
	});
	writeFile(join(cwd, memo), "old text\n");
	git(cwd, "init", "-q");
	git(cwd, "add", "--", memo);
	git(cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "base");
	const result = await loadExtension().tools.get("subagent")!
		.execute("exact-write-paths", { role: "implementer", task: "Update the two files as written" }, undefined, undefined, context());
	assert.equal(result.details.status, "completed", result.details.reason);
	const candidate = result.details.candidate;
	assert.ok(candidate);
	assert.equal(git(candidate.worktree, "show", `${candidate.commit}:${declaration}`), "export {};");
	assert.equal(git(candidate.worktree, "show", `${candidate.commit}:${memo}`), "new text");
	assert.equal(existsSync(join(cwd, declaration)), false);
	assert.equal(readFileSync(join(cwd, memo), "utf8"), "old text\n");
});

function launchParent(t: TestContext, agentDir: string, cwd: string, { session = false, thinkingLevel }: { session?: boolean; thinkingLevel?: string } = {}) {
	const child = spawn("pi", [
		"--mode", "json", "-p", ...(session ? [] : ["--no-session"]), "--agent-dir", agentDir,
		...(thinkingLevel ? ["--thinking", thinkingLevel] : []),
		"--no-extensions", "--no-context-files", "--no-skills", "--no-mcp", "--no-approve", "--offline",
		"--tools", "subagent", "--provider", "testfixture", "--model", "tracer-model",
		"--extension", fileURLToPath(new URL("../extensions/subagent/index.ts", import.meta.url)),
		"--", "Dispatch the subagent using the foreground interface.",
	], { cwd, env: { ...process.env, TMPDIR: agentDir }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
	child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
	const finished = once(child, "close").then(([code]) => ({ code, stdout, stderr }));
	t.after(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await finished;
	});
	return { child, finished };
}

test("真实父 Pi 加载扩展并通过公开 schema 调用子 Pi", { timeout: 15_000 }, async (t) => {
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		if (!toolNames(body).includes("subagent")) return writeText("answer from the foreground child");
		const childResult = body.messages.find((message: any) => message.role === "tool");
		if (childResult) writeText(`parent saw ${JSON.stringify(childResult.content)}`);
		else callTool("subagent", { role: "scout", task: "Report a short answer" });
	});
	const { finished } = launchParent(t, agentDir, cwd);
	const { code, stdout, stderr } = await finished;
	assert.equal(code, 0, stderr);
	assert.equal(model.requests.length, 3);
	const subagentTool = model.requests[0].tools.find((entry: any) => entry.function?.name === "subagent").function;
	assert.match(subagentTool.description, /successful implementer.*unapplied candidate commit.*committable changes/i);
	const parentRules = model.requests[0].messages
		.filter((message: any) => message.role === "system" || message.role === "developer")
		.map((message: any) => message.content);
	assert.match(JSON.stringify(parentRules), /Call subagent directly, even in parallel.*codemode for scripted orchestration or result filtering.*one assistant message; wait for dependencies/);
	const schema = subagentTool.parameters;
	assert.match(schema.properties.model.description, /provider\/model-id.*role setting, then shared default/);
	assert.match(schema.properties.thinkingLevel.description, /role setting, then shared default/);
	assert.match(schema.properties.role.description, /default: scout.*scout locates code.*planner plans changes.*reviewer reviews.*researcher synthesizes.*implementer edits a separate worktree/);
	assert.deepEqual(schema.properties.role.enum, ["scout", "planner", "reviewer", "researcher", "implementer"]);
	assert.deepEqual(schema.required, ["task"]);
	assert.match(schema.properties.task.description, /self-contained/i);
	const childTools = model.requests[1].tools.map((entry: any) => entry.function);
	const find = childTools.find((tool: any) => tool.name === "find");
	const grep = childTools.find((tool: any) => tool.name === "grep");
	assert.match(find.parameters.properties.pattern.description, /filename glob.*no slashes.*path/i);
	assert.match(grep.parameters.properties.pattern.description, /regex.*literal/i);
	assert.equal(Object.hasOwn(grep.parameters.properties, "context"), false);
	assert.match(JSON.stringify(model.requests[1].messages), /Locate relevant code and report concise findings with file references\./);
	assert.match(stdout, /parent saw.*answer from the foreground child/);
	assert.equal(existsSync(join(agentDir, "subagent-supervisor")), false);
});

test("真实父 Pi 发布当前搜索和最近动作，最终结果不包含进度", { timeout: 15_000 }, async (t) => {
	const pattern = "DO_NOT_FORWARD_SEARCH_PATTERN";
	const match = "DO_NOT_FORWARD_MATCHED_CONTENT";
	const releaseAnswer = deferred();
	const sawRecent = deferred();
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		const result = body.messages.find((message: any) => message.role === "tool");
		if (toolNames(body).includes("subagent")) {
			if (result) writeText("parent received the report");
			else callTool("subagent", { task: "Search the project" });
		} else if (result) void releaseAnswer.promise.then(() => writeText("Child report"));
		else callTool("grep", { path: "src", pattern });
	});
	writeFile(join(cwd, "src", "fixture.txt"), `${pattern} ${match}\n`);

	const { child, finished } = launchParent(t, agentDir, cwd);
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		if (!line.startsWith("{")) return;
		const event = JSON.parse(line);
		if (event.type === "tool_execution_update" && event.toolName === "subagent" && event.partialResult.details.recent?.tool === "grep") sawRecent.resolve();
	});
	try {
		await bounded(sawRecent.promise);
	} finally {
		lines.close();
		releaseAnswer.resolve();
	}
	const { code, stdout, stderr } = await finished;
	assert.equal(code, 0, stderr);
	const events = stdout.trim().split("\n").map((line) => JSON.parse(line));
	const doneIndex = events.findIndex((event) => event.type === "tool_execution_end" && event.toolName === "subagent");
	assert.notEqual(doneIndex, -1);
	const done = events[doneIndex];
	const updates = events.filter((event) => event.type === "tool_execution_update" && event.toolName === "subagent");
	assert.ok(updates.length > 0, "the parent emits partial results");
	assert.ok(updates.every((event) => event.toolCallId === done.toolCallId && events.indexOf(event) < doneIndex));
	const details = updates.map((event) => event.partialResult.details);
	assert.equal(details[0].phase, "preparing");
	assert.equal(details[0].model, "testfixture/tracer-model");
	assert.equal(details[0].thinkingLevel, "off");
	const current = details.find((entry) => entry.current?.tool === "grep");
	assert.equal(current?.current.target, "src");
	const recent = details.find((entry) => entry.recent?.tool === "grep");
	assert.equal(recent?.recent.target, "src");
	assert.equal(recent?.recent.status, "completed");
	assert.ok(details.some((entry) => entry.usage?.input === 20 && entry.usage?.output === 10));
	assert.ok(details.some((entry) => entry.usage?.input === 40 && entry.usage?.output === 20));
	assert.ok(!JSON.stringify(updates).includes(pattern));
	assert.ok(!JSON.stringify(updates).includes(match));
	assert.equal(done.result.details.role, "scout");
	assert.equal(done.result.details.status, "completed");
	assert.equal(done.result.details.model, "testfixture/tracer-model");
	assert.equal(done.result.details.thinkingLevel, "off");
	assert.equal(done.result.details.output, "Child report");
	assert.equal(done.result.details.usage.input, 40);
	assert.equal(done.result.details.usage.output, 20);
	assert.equal(done.result.details.usage.cacheHitRate, 0);
	assert.match(stdout, /parent received the report/);
	const parentRequests = model.requests.filter((request) => toolNames(request).includes("subagent"));
	assert.equal(parentRequests.length, 2);
	const parentToolResult = parentRequests[1].messages.find((message: any) => message.role === "tool");
	assert.match(JSON.stringify(parentToolResult.content), /Child report/);
	assert.doesNotMatch(JSON.stringify(parentToolResult.content), /Calling|Last:/);

	const render = loadExtension().tools.get("subagent")!.renderResult!;
	const theme = { fg: (_color: string, text: string) => text } as Parameters<typeof render>[2];
	const ctx = {} as Parameters<typeof render>[3];
	const options = { expanded: false, isPartial: true };
	assert.equal(render({ content: [], details: details[0] }, options, theme, ctx).render(100).join("\n").trimEnd(), "scout · Preparing child Pi");
	assert.match(render({ content: [], details: current }, options, theme, ctx).render(100).join("\n"), /scout · Calling grep src/);
	assert.match(render({ content: [], details: recent }, options, theme, ctx).render(100).join("\n"), /Waiting for child Pi · Last: grep src \(completed\)/);
	assert.deepEqual(render(done.result, { ...options, isPartial: false }, theme, ctx).render(100).map((line) => line.trimEnd()), [
		"completed scout",
		"Usage: in 40 · out 20 · cache 0%",
		"Child report",
	]);
});

test("对外返回 token、缓存命中率和模型信息，并计入父会话", { timeout: 15_000 }, async (t) => {
	const { context } = await fixture(t, (_body, { writeText }) => {
		writeText("usage answer", {
			prompt_tokens: 30,
			completion_tokens: 10,
			total_tokens: 40,
			prompt_tokens_details: { cached_tokens: 12 },
		});
	});
	const extension = loadExtension();
	const updates: any[] = [];
	const result = await extension.tools.get("subagent")!.execute(
		"usage",
		{ role: "scout", task: "Report usage" },
		undefined,
		(update) => updates.push(update.details),
		context(),
	);
	assert.equal(result.details.status, "completed");
	assert.equal(result.details.model, "testfixture/tracer-model");
	assert.equal(result.details.thinkingLevel, "off");
	assert.equal(result.details.usage.input, 18);
	assert.equal(result.details.usage.output, 10);
	assert.equal(result.details.usage.cacheRead, 12);
	assert.equal(result.details.usage.cacheWrite, 0);
	assert.equal(result.details.usage.totalTokens, 40);
	assert.equal(result.details.usage.cacheHitRate, 0.4);
	assert.ok(updates.some((details) => details.usage?.input === 18
		&& details.usage.output === 10
		&& details.usage.cacheHitRate === 0.4
		&& details.model === "testfixture/tracer-model"
		&& details.thinkingLevel === "off"));
	assert.equal(extension.usageRecords.length, 1);
	const record = extension.usageRecords[0];
	assert.equal(record.kind, "subagent");
	assert.equal(record.provider, "testfixture");
	assert.equal(record.model, "tracer-model");
	assert.equal(record.note, "scout");
	assert.equal(record.usage.input, 18);
	assert.equal(record.usage.output, 10);
	assert.equal(record.usage.cacheRead, 12);
	assert.equal(record.usage.cacheHitRate, undefined);
});

function sessionFiles(dir: string): string[] {
	const files: string[] = [];
	if (!existsSync(dir)) return files;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) files.push(...sessionFiles(path));
		else if (entry.name.endsWith(".jsonl")) files.push(path);
	}
	return files;
}

test("真实父 Pi 会话记录子任务 usage", { timeout: 15_000 }, async (t) => {
	const { agentDir, cwd } = await fixture(t, (body, { callTool, writeText }) => {
		if (!toolNames(body).includes("subagent")) return writeText("child answer");
		const result = body.messages.find((message: any) => message.role === "tool");
		if (result) writeText("parent saw child");
		else callTool("subagent", { role: "scout", task: "Report usage" });
	});
	const { finished } = launchParent(t, agentDir, cwd, { session: true });
	const { code, stderr } = await finished;
	assert.equal(code, 0, stderr);
	const files = sessionFiles(join(agentDir, "sessions"));
	assert.ok(files.length > 0, "the parent session file exists");
	const entries = files.flatMap((file) => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
	const usageEntry = entries.find((entry: any) => entry.type === "usage" && entry.kind === "subagent");
	assert.ok(usageEntry, "the parent session records the subagent usage entry");
	assert.equal(usageEntry.provider, "testfixture");
	assert.equal(usageEntry.model, "tracer-model");
	assert.equal(usageEntry.note, "scout");
	assert.equal(usageEntry.usage.input, 20);
	assert.equal(usageEntry.usage.output, 10);
	assert.equal(usageEntry.usage.cacheHitRate, undefined);
});

test("按配置限制未结束任务并排队，每个调用仍独立返回结果", { timeout: 15_000 }, async (t) => {
	const ids = ["task-1", "task-2", "task-3", "task-4"];
	const pending = new Map<string, { writeText: (text: string) => void }>();
	const started = new Set<string>();
	const waiters = new Map<string, () => void>();
	const waitForStart = (id: string) => new Promise<void>((resolve) => {
		if (started.has(id)) resolve();
		else waiters.set(id, resolve);
	});
	const { agentDir, context, model } = await fixture(t, (body, controls) => {
		const id = ids.find((value) => JSON.stringify(body.messages).includes(value));
		assert.ok(id, "the child request contains its task id");
		pending.set(id, controls);
		started.add(id);
		waiters.get(id)?.();
		waiters.delete(id);
	});
	writeConfig(agentDir, { limits: { maxTasks: 3, maxConcurrency: 2 } });
	const tool = loadExtension().tools.get("subagent")!;
	const phases = new Map<string, string[]>();
	const statuses = new Map<string, string[]>();
	const calls = ids.map((task) => tool.execute(task, { task }, undefined, ({ details }: any) => {
		const seen = phases.get(task) ?? [];
		seen.push(details.phase);
		phases.set(task, seen);
		const seenStatus = statuses.get(task) ?? [];
		seenStatus.push(details.status);
		statuses.set(task, seenStatus);
	}, context()));
	await bounded(waitForStart("task-1"));
	await bounded(waitForStart("task-2"));
	const rejected = await calls[3];
	assert.equal(rejected.details.status, "failed");
	assert.match(rejected.details.reason, /Too many unfinished subagent tasks \(limit 3\)/);
	assert.equal(phases.get("task-3")?.includes("queued"), true);
	assert.equal(statuses.get("task-3")?.includes("queued"), true);
	assert.equal(pending.has("task-3"), false);
	assert.equal(model.requests.length, 2);
	pending.get("task-1")!.writeText("first result");
	await bounded(waitForStart("task-3"));
	assert.equal(pending.has("task-3"), true);
	pending.get("task-2")!.writeText("second result");
	pending.get("task-3")!.writeText("third result");
	const [first, second, third] = await Promise.all(calls.slice(0, 3));
	assert.equal(first.details.status, "completed");
	assert.equal(second.details.status, "completed");
	assert.equal(third.details.status, "completed");
	assert.match(first.details.output, /first result/);
	assert.match(second.details.output, /second result/);
	assert.match(third.details.output, /third result/);
});

test("排队中的调用被取消后不再启动", { timeout: 10_000 }, async (t) => {
	const pending = new Map<string, { writeText: (text: string) => void }>();
	const started = new Set<string>();
	const waiters = new Map<string, () => void>();
	const waitForStart = (id: string) => new Promise<void>((resolve) => {
		if (started.has(id)) resolve();
		else waiters.set(id, resolve);
	});
	const { agentDir, context, model } = await fixture(t, (body, controls) => {
		const id = ["held", "queued"].find((value) => JSON.stringify(body.messages).includes(value));
		assert.ok(id);
		pending.set(id, controls);
		started.add(id);
		waiters.get(id)?.();
		waiters.delete(id);
	});
	writeConfig(agentDir, { limits: { maxTasks: 2, maxConcurrency: 1 } });
	const tool = loadExtension().tools.get("subagent")!;
	const held = tool.execute("held", { task: "held" }, undefined, undefined, context());
	await bounded(waitForStart("held"));
	const abort = new AbortController();
	const queued = tool.execute("queued", { task: "queued" }, abort.signal, undefined, context());
	abort.abort();
	const cancelled = await queued;
	assert.equal(cancelled.details.status, "cancelled");
	assert.equal(pending.has("queued"), false);
	pending.get("held")!.writeText("held done");
	assert.equal((await held).details.status, "completed");
	assert.equal(model.requests.length, 1);
});

test("运行中修改 limits 只影响新任务的准入，已有排队任务仍接过槽位", { timeout: 15_000 }, async (t) => {
	const ids = ["first-held", "older-waiter", "new-arrival"];
	const started = new Map(ids.map((id) => [id, deferred()]));
	const pending = new Map<string, (text: string) => void>();
	const { agentDir, context } = await fixture(t, (body, { writeText }) => {
		const id = ids.find((value) => JSON.stringify(body.messages).includes(value));
		assert.ok(id, "the child request contains its task id");
		pending.set(id, writeText);
		started.get(id)!.resolve();
	});
	const tool = loadExtension().tools.get("subagent")!;
	const dispatch = (task: string) => tool.execute(task, { task }, undefined, undefined, context());

	writeConfig(agentDir, { limits: { maxTasks: 4, maxConcurrency: 1 } });
	const first = dispatch("first-held");
	await bounded(started.get("first-held")!.promise);
	const older = dispatch("older-waiter");

	writeConfig(agentDir, { limits: { maxTasks: 4, maxConcurrency: 2 } });
	const newcomer = dispatch("new-arrival");
	await bounded(started.get("new-arrival")!.promise);
	assert.equal(pending.has("older-waiter"), false);

	writeConfig(agentDir, { limits: { maxTasks: 2, maxConcurrency: 1 } });
	const rejected = await dispatch("over-new-limit");
	assert.equal(rejected.details.status, "failed");
	assert.match(rejected.details.reason, /Too many unfinished subagent tasks \(limit 2\)/);
	pending.get("new-arrival")!("new arrival completed");
	await bounded(started.get("older-waiter")!.promise);
	pending.get("older-waiter")!("older waiter completed while the first was held");
	assert.equal((await older).details.status, "completed");
	pending.get("first-held")!("first completed");
	assert.equal((await first).details.status, "completed");
	assert.equal((await newcomer).details.status, "completed");
});

test("配置的角色模型覆盖共享默认模型，未配置的角色继承默认值", { timeout: 20_000 }, async (t) => {
	const { agentDir, context, model } = await fixture(t, (_body, { writeText }) => writeText("configured-model-ok"));
	writeConfig(agentDir, { roles: { reviewer: { model: "otherfixture/other-model" } } });
	const tool = loadExtension().tools.get("subagent")!;

	const reviewer = await tool.execute("cfg-reviewer", { role: "reviewer", task: "Review the change" }, undefined, undefined, context());
	assert.equal(reviewer.details.status, "completed", reviewer.details.reason);
	assert.equal(reviewer.details.model, "otherfixture/other-model");
	assert.equal(reviewer.details.thinkingLevel, "off");
	assert.equal(model.requests.length, 1);
	assert.equal(model.requests[0].model, "other-model");

	const scout = await tool.execute("cfg-scout", { role: "scout", task: "Read the workspace" }, undefined, undefined, context());
	assert.equal(scout.details.status, "completed", scout.details.reason);
	assert.equal(scout.details.model, "testfixture/tracer-model");
	assert.equal(model.requests.length, 2);
	assert.equal(model.requests[1].model, "tracer-model");
});

test("未设置共享默认值时，非交互调用提示设置且不派发子任务", { timeout: 15_000 }, async (t) => {
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		if (body.messages.some((message: any) => message.role === "tool")) return writeText("parent finished without a child");
		callTool("subagent", { task: "Read the workspace", model: "otherfixture/other-model", thinkingLevel: "off" });
	});
	rmSync(join(agentDir, "subagent.json"));
	const { code, stdout, stderr } = await launchParent(t, agentDir, cwd).finished;
	assert.equal(code, 0, stderr);
	assert.match(stdout, /Configure subagent defaults with \/subagent-set/);
	assert.match(stdout, /parent finished without a child/);
	assert.equal(existsSync(join(agentDir, "subagent.json")), false);
	assert.equal(model.requests.length, 2);
	assert.ok(model.requests.every((body) => toolNames(body).includes("subagent")));
});

test("共享默认模型不可用时，只阻止实际选中该模型的任务", { timeout: 15_000 }, async (t) => {
	const { agentDir, context, model } = await fixture(t, (_body, { writeText }) => writeText("selected model ran"));
	writeConfig(agentDir, {
		defaults: { model: "testfixture/unavailable", thinkingLevel: "low" },
		roles: { reviewer: { model: "otherfixture/other-model" } },
	});
	const tool = loadExtension().tools.get("subagent")!;
	const inherits = await tool.execute("bad-default", { task: "Read the workspace" }, undefined, undefined, context());
	assert.match(inherits.details.reason ?? "", /defaults\.model.*not an available model/);
	const override = await tool.execute("role-model", { task: "Review the change", role: "reviewer" }, undefined, undefined, context());
	assert.equal(override.details.status, "completed", override.details.reason);
	assert.deepEqual(model.requests.map((request) => request.model), ["other-model"]);
});

test("配置错误时直接失败，不启动子 Pi", { timeout: 15_000 }, async (t) => {
	const { agentDir, context, model } = await fixture(t, (_body, { writeText }) => writeText("must not run"));
	const tool = loadExtension().tools.get("subagent")!;
	const cases: Array<[string, string]> = [
		["bad JSON", "{ roles: "],
		["unknown role", JSON.stringify({ roles: { nobody: { model: "otherfixture/other-model" } } })],
		["unknown top key", JSON.stringify({ role: {} })],
		["unknown entry key", JSON.stringify({ roles: { scout: { models: "otherfixture/other-model" } } })],
		["missing provider", JSON.stringify({ roles: { scout: { model: "tracer-model" } } })],
		["bad thinking level", JSON.stringify({ roles: { scout: { thinkingLevel: "extreme" } } })],
		["empty selection", JSON.stringify({ roles: { scout: {} } })],
	];
	for (const [label, text] of cases) {
		writeFile(join(agentDir, "subagent.json"), text);
		const result = await tool.execute(`bad-${label}`, { task: "Read the workspace" }, undefined, undefined, context());
		assert.equal(result.details.status, "failed", label);
		assert.match(result.details.reason ?? "", /subagent\.json/, label);
	}
	assert.equal(model.requests.length, 0);
});

test("配置了不存在的模型或缺少凭据时明确报错", { timeout: 15_000 }, async (t) => {
	const { agentDir, context, model } = await fixture(t, (_body, { writeText }) => writeText("must not run"));
	const tool = loadExtension().tools.get("subagent")!;

	writeConfig(agentDir, { roles: { reviewer: { model: "otherfixture/missing-model" } } });
	const unknown = await tool.execute("unknown-model", { role: "reviewer", task: "Review" }, undefined, undefined, context());
	assert.equal(unknown.details.status, "failed");
	assert.match(unknown.details.reason ?? "", /roles\.reviewer\.model.*not an available model/);

	writeConfig(agentDir, { roles: { reviewer: { model: "otherfixture/other-model" } } });
	const unauth = context();
	unauth.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: false, error: 'No API key found for "otherfixture"' });
	const missingAuth = await tool.execute("missing-auth", { role: "reviewer", task: "Review" }, undefined, undefined, unauth);
	assert.equal(missingAuth.details.status, "failed");
	assert.match(missingAuth.details.reason ?? "", /roles\.reviewer\.model/);
	assert.match(missingAuth.details.reason ?? "", /No API key found/);
	assert.equal(model.requests.length, 0);
});

test("真实父 Pi 按角色配置把子 Pi 切到指定模型", { timeout: 15_000 }, async (t) => {
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		if (!toolNames(body).includes("subagent")) return writeText("answer from the configured child");
		const childResult = body.messages.find((message: any) => message.role === "tool");
		if (childResult) writeText(`parent saw ${JSON.stringify(childResult.content)}`);
		else callTool("subagent", { role: "reviewer", task: "Review the change" });
	});
	writeConfig(agentDir, { roles: { reviewer: { model: "otherfixture/other-model" } } });
	const { finished } = launchParent(t, agentDir, cwd);
	const { code, stdout, stderr } = await finished;
	assert.equal(code, 0, stderr);
	assert.equal(model.requests.length, 3);
	assert.equal(model.requests[1].model, "other-model");
	assert.match(stdout, /parent saw.*answer from the configured child/);
});

test("真实父 Pi 单次覆盖模型和思考档，缺少的字段独立回退", { timeout: 15_000 }, async (t) => {
	const calls = [
		{ model: "otherfixture/other-model", thinkingLevel: "high" },
		{ model: "otherfixture/other-model" },
		{ thinkingLevel: "medium" },
		{ role: "scout", model: "otherfixture/other-model" },
		{ role: "researcher" },
	];
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		if (!toolNames(body).includes("subagent")) return writeText("child answer");
		const completed = body.messages.filter((message: any) => message.role === "tool").length;
		if (completed >= calls.length) return writeText("parent saw all children");
		callTool("subagent", { role: "reviewer", task: "Review the change", ...calls[completed] });
	});
	writeModelsConfig(agentDir, model.baseUrl, { reasoning: true });
	writeConfig(agentDir, {
		defaults: { model: "otherfixture/other-model", thinkingLevel: "high" },
		roles: {
			reviewer: { model: "testfixture/tracer-model", thinkingLevel: "low" },
			researcher: { model: "otherfixture/other-model" },
		},
	});
	const { code, stdout, stderr } = await launchParent(t, agentDir, cwd, { thinkingLevel: "minimal" }).finished;
	assert.equal(code, 0, stderr);
	assert.match(stdout, /parent saw all children/);
	const childRequests = model.requests.filter((body) => !toolNames(body).includes("subagent"));
	assert.deepEqual(childRequests.map((body) => [body.model, body.reasoning_effort]), [
		["other-model", "high"], ["other-model", "low"], ["tracer-model", "medium"],
		["other-model", "high"], ["other-model", "high"],
	]);
	const results = stdout.trim().split("\n").map((line) => JSON.parse(line))
		.filter((event) => event.type === "tool_execution_end" && event.toolName === "subagent")
		.map((event) => event.result.details);
	assert.deepEqual(results.map((details) => [details.status, details.model, details.thinkingLevel]), [
		["completed", "otherfixture/other-model", "high"],
		["completed", "otherfixture/other-model", "low"],
		["completed", "testfixture/tracer-model", "medium"],
		["completed", "otherfixture/other-model", "high"],
		["completed", "otherfixture/other-model", "high"],
	]);
});

test("真实父 Pi 拒绝无效的调用覆盖，不回退到可用的角色模型", { timeout: 15_000 }, async (t) => {
	const calls = [
		{ model: "not-qualified" },
		{ model: "otherfixture/unknown" },
		{ thinkingLevel: "extreme" },
		{ model: null },
		{ thinkingLevel: null },
	];
	const { agentDir, cwd, model } = await fixture(t, (body, { callTool, writeText }) => {
		const completed = body.messages.filter((message: any) => message.role === "tool").length;
		if (completed >= calls.length) return writeText("parent saw all rejections");
		callTool("subagent", { role: "reviewer", task: "Review the change", ...calls[completed] });
	});
	writeConfig(agentDir, { roles: {
		reviewer: { model: "otherfixture/other-model", thinkingLevel: "low" },
	} });
	const { code, stdout, stderr } = await launchParent(t, agentDir, cwd).finished;
	assert.equal(code, 0, stderr);
	assert.match(stdout, /parent saw all rejections/);
	assert.ok(model.requests.every((body) => toolNames(body).includes("subagent")), "invalid overrides must not start a child");
	const results = stdout.trim().split("\n").map((line) => JSON.parse(line))
		.filter((event) => event.type === "tool_execution_end" && event.toolName === "subagent");
	assert.deepEqual(results.map((event) => event.isError), calls.map(() => true));
	for (const [i, expected] of [/model.*provider\/model-id/, /model.*not an available model/, /thinkingLevel/, /model/, /thinkingLevel/].entries()) {
		assert.match(JSON.stringify(results[i].result.content), expected);
	}
});

test("父 Pi 被终止后，进行中的子 Pi 模型连接会关闭", { timeout: 15_000 }, async (t) => {
	const started = deferred();
	const closed = deferred();
	const { agentDir, cwd } = await fixture(t, (body, { res, callTool }) => {
		if (toolNames(body).includes("subagent")) return callTool("subagent", { task: "Wait for the model" });
		res.setHeader("Content-Type", "text/event-stream");
		res.flushHeaders();
		res.once("close", closed.resolve);
		started.resolve();
	});
	const { child, finished } = launchParent(t, agentDir, cwd);
	await bounded(started.promise);
	assert.equal(child.kill("SIGKILL"), true);
	await finished;
	await bounded(closed.promise);
});
