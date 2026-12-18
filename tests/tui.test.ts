import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";
import { createTempTracker, startModelFixture, writeFile, writeModelsConfig, writePiSearchFixtures, type ModelResponder } from "./support/harness.ts";

const hasPty = process.platform === "linux" && spawnSync("script", ["--version"], { encoding: "utf8" }).stdout?.includes("util-linux");
const tuiTest = { timeout: 25_000, skip: !hasPty && "requires util-linux script for a real terminal" };
const enter = "\r";
const down = "\x1b[B";
const esc = "\x1b";
const setupHint = "Configure subagent defaults with /subagent-set";

async function terminal(t: TestContext, respond: ModelResponder, { cols = 120, rows = 38, otherModelId = "other-model", thinking }: { cols?: number; rows?: number; otherModelId?: string; thinking?: string } = {}) {
	const temp = createTempTracker();
	const agentDir = temp.dir("subagent-tui-agent-");
	const cwd = temp.dir("subagent-tui-workspace-");
	const model = await startModelFixture(respond);
	writeModelsConfig(agentDir, model.baseUrl, { reasoning: true });
	const registry = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
	registry.providers.otherfixture.models[0].reasoning = false;
	registry.providers.otherfixture.models[0].id = otherModelId;
	writeFile(join(agentDir, "models.json"), JSON.stringify(registry));
	writePiSearchFixtures(agentDir);
	const config = join(agentDir, "subagent.json");
	const child = spawn("script", ["-qefc", [
		`stty cols ${cols} rows ${rows}; exec pi --no-extensions --no-skills --no-mcp --no-context-files --no-approve --offline`,
		'--agent-dir "$PI_CODING_AGENT_DIR" --extension "$SUBAGENT_TEST_EXTENSION"',
		`--provider testfixture --model tracer-model --models testfixture/tracer-model${thinking ? ` --thinking ${thinking}` : ""}`,
	].join(" "), "/dev/null"], {
		cwd, env: { ...process.env, HOME: cwd, TERM: "xterm-256color", PI_CODING_AGENT_DIR: agentDir,
			SUBAGENT_TEST_EXTENSION: fileURLToPath(new URL("../extensions/subagent/index.ts", import.meta.url)) },
		stdio: "pipe",
	});
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
	child.stderr.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
	const finished = once(child, "close");
	t.after(async () => {
		if (child.exitCode === null) child.kill("SIGTERM");
		try { await finished; } finally { await model.close(); temp.cleanup(); }
	});
	function send(keys: string) { child.stdin.write(keys); }
	async function waitFor(fragment: string, since = 0) {
		const until = Date.now() + 3_500;
		while (Date.now() < until && child.exitCode === null) {
			if (stripVTControlCharacters(output.slice(since)).includes(fragment)) return;
			await delay(20);
		}
		assert.fail(`Did not see ${JSON.stringify(fragment)} in Pi terminal:\n${stripVTControlCharacters(output.slice(-9000))}`);
	}
	async function step(keys: string, fragment: string) {
		const since = output.length;
		send(keys);
		await waitFor(fragment, since);
	}
	async function quit() {
		send(`/quit${enter}`);
		const [code] = await finished;
		assert.equal(code, 0, stripVTControlCharacters(output.slice(-6000)));
	}
	return { model, config, agentDir, send, waitFor, step, quit, mark: () => output.length,
		textSince: (since: number) => stripVTControlCharacters(output.slice(since)),
	};
}

function sessionEntries(agentDir: string) {
	const dir = join(agentDir, "sessions");
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.filter((entry) => entry.endsWith(".jsonl"))
		.flatMap((entry) => readFileSync(join(dir, entry), "utf8").trim().split("\n").map((line) => JSON.parse(line)));
}

test("真实 TUI 用带边框的设置面板补齐配置并保留角色、并发和时限", tuiTest, async (t) => {
	const pi = await terminal(t, (_body, { writeText }) => writeText("unexpected request"));
	await pi.waitFor(setupHint);
	assert.equal(existsSync(pi.config), false);
	await pi.step(`/subagent Read the project${enter}`, setupHint);
	const legacy = {
		roles: { reviewer: { thinkingLevel: "high" } }, limits: { maxTasks: 4, maxConcurrency: 2 },
		timeouts: { maxRunMs: 600_000 },
	};
	writeFile(pi.config, JSON.stringify(legacy));
	const opened = pi.mark();
	await pi.step(`/subagent-set${enter}`, "╭─ 子任务设置 · /subagent-set");
	assert.match(pi.textSince(opened), /› 模型\s+未设置 · Enter 选择/);
	assert.match(pi.textSince(opened), /╰.*↑↓ 移动 · Enter 编辑\/保存 · Esc 退出/);
	await pi.step(enter, "筛选:");
	await pi.step("otherfixture", "otherfixture/other-model");
	await pi.step(enter, "otherfixture/other-model");
	await delay(80);
	await pi.step(down, "› 思考档");
	await pi.step(enter, "off");
	await pi.step(enter, "off");
	await delay(80);
	assert.deepEqual(JSON.parse(readFileSync(pi.config, "utf8")), legacy, "draft changes must not write the file");
	await pi.step(down.repeat(6) + enter, "Subagent settings saved.");
	assert.deepEqual(JSON.parse(readFileSync(pi.config, "utf8")), {
		defaults: { model: "otherfixture/other-model", thinkingLevel: "off" }, ...legacy,
	});
	assert.equal(pi.model.requests.length, 0);
	await pi.quit();
});

test("真实 TUI 在窄终端显示长模型与思考档，无推理模型可切换继承而不增加档位", tuiTest, async (t) => {
	const otherModelId = "example-org/very-long-catalog-model-identifier-for-local-testing-20261217-v1";
	const pi = await terminal(t, (_body, { writeText }) => writeText("unexpected request"), { cols: 80, otherModelId });
	await pi.waitFor(setupHint);
	writeFile(pi.config, " \n\t");
	await pi.step(`/subagent-set${enter}`, "invalid JSON");
	assert.equal(readFileSync(pi.config, "utf8"), " \n\t");

	const defaults = { model: `otherfixture/${otherModelId}`, thinkingLevel: "off" };
	writeFile(pi.config, JSON.stringify({ defaults }));
	const opened = pi.mark();
	await pi.step(`/subagent-set${enter}`, "╭─ 子任务设置 · /subagent-set");
	assert.match(pi.textSince(opened), /otherfixture\/example-org\/very-long-catalog-model-identifier-for-local-/);
	assert.match(pi.textSince(opened), /testing-20261217-v1 ›/);
	await pi.step(down.repeat(2) + enter, "子任务设置 · scout");
	await pi.step(enter, "继承模型");
	pi.send(enter);
	await delay(80);
	await pi.step(down + enter, "off (inherit)");
	assert.doesNotMatch(pi.textSince(opened), /继承思考档 \(off\)/);
	await pi.step("\t", "off (override)");
	pi.send(enter);
	await delay(80);
	await pi.step(esc, "╭─ 子任务设置 · /subagent-set");
	await pi.step(down.repeat(5) + enter, "Subagent settings saved.");
	assert.deepEqual(JSON.parse(readFileSync(pi.config, "utf8")).roles, { scout: { thinkingLevel: "off" } });

	const preview = pi.mark();
	await pi.step(`/subagent Inspect the fixture${enter}`, "╭─ 手动派发 · /subagent");
	assert.match(pi.textSince(preview), /off（角色覆盖）/);
	assert.equal(pi.model.requests.length, 0, "preview does not start a task");
});

test("真实 TUI 只改模型不会改写已保存的思考档", tuiTest, async (t) => {
	const pi = await terminal(t, (_body, { writeText }) => writeText("unexpected request"));
	await pi.waitFor(setupHint);
	writeFile(pi.config, JSON.stringify({
		defaults: { model: "testfixture/tracer-model", thinkingLevel: "high" },
		roles: { scout: { model: "testfixture/tracer-model", thinkingLevel: "high" } },
	}));
	await pi.step(`/subagent-set${enter}`, "╭─ 子任务设置 · /subagent-set");
	await pi.step(enter, "筛选:");
	await pi.step("otherfixture", "otherfixture/other-model");
	await pi.step(enter, "otherfixture/other-model");
	await delay(80);
	await pi.step(down.repeat(2) + enter, "子任务设置 · scout");
	await pi.step(enter, "筛选:");
	await pi.step("otherfixture", "继承模型");
	await pi.step(down, "› otherfixture/other-model");
	pi.send(enter);
	await delay(80);
	await pi.step(esc, "╭─ 子任务设置 · /subagent-set");
	await pi.step(down.repeat(5) + enter, "Subagent settings saved.");
	const saved = JSON.parse(readFileSync(pi.config, "utf8"));
	assert.equal(saved.defaults.model, "otherfixture/other-model");
	assert.equal(saved.defaults.thinkingLevel, "high");
	assert.equal(saved.roles.scout.model, "otherfixture/other-model");
	assert.equal(saved.roles.scout.thinkingLevel, "high");
	await pi.quit();
});

test("真实 TUI 首次设置预选父 Pi 的思考档", tuiTest, async (t) => {
	const pi = await terminal(t, (_body, { writeText }) => writeText("unexpected request"), { thinking: "high" });
	await pi.waitFor(setupHint);
	await pi.step(`/subagent-set${enter}`, "╭─ 子任务设置 · /subagent-set");
	await pi.step(enter, "筛选:");
	pi.send(enter);
	await delay(80);
	await pi.step(down + enter, "› high");
	pi.send(enter);
	await delay(80);
	await pi.step(down.repeat(6) + enter, "Subagent settings saved.");
	assert.deepEqual(JSON.parse(readFileSync(pi.config, "utf8")).defaults, { model: "testfixture/tracer-model", thinkingLevel: "high" });
	await pi.quit();
});

test("真实 TUI 短终端显示空任务错误且运行卡可滚动到用量", tuiTest, async (t) => {
	let requests = 0;
	const pi = await terminal(t, (_body, { callTool, res }) => {
		if (++requests === 1) callTool("ls", { path: "." });
		else res.flushHeaders();
	}, { cols: 76, rows: 9 });
	await pi.waitFor(setupHint);
	writeFile(pi.config, JSON.stringify({ defaults: { model: "otherfixture/other-model", thinkingLevel: "off" } }));
	await pi.step(`/subagent${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(down.repeat(4), "› 开始运行");
	await pi.step(enter, "Provide a nonempty task");
	assert.equal(pi.model.requests.length, 0);
	pi.send(esc);
	await delay(120);
	await pi.step(`/subagent Inspect a file${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(down.repeat(4) + enter, "╭─ 子任务运行中");
	await pi.waitFor("最近 ls");
	const until = Date.now() + 2_200;
	while (requests < 2 && Date.now() < until) await delay(20);
	assert.equal(requests, 2);
	await pi.step(down.repeat(3), "缓存命中 0%");
	await pi.step(esc, "Cancelled by the parent Pi session.");
	await pi.quit();
});

test("真实 TUI 手动独立派发、记录结果与 usage，并用 Esc 取消下一次子任务", tuiTest, async (t) => {
	let closed = false;
	let requestCount = 0;
	const pi = await terminal(t, (_body, { writeText, res }) => {
		if (++requestCount === 1) writeText("manual child report", { prompt_tokens: 21, completion_tokens: 4, total_tokens: 25 });
		else if (requestCount === 2) {
			res.flushHeaders();
			res.once("close", () => { closed = true; });
		} else writeText("parent follow-up");
	});
	await pi.waitFor(setupHint);
	const before = JSON.stringify({ defaults: { model: "otherfixture/other-model", thinkingLevel: "off" } });
	writeFile(pi.config, before);
	const opened = pi.mark();
	await pi.step(`/subagent Read the local fixture${enter}`, "╭─ 手动派发 · /subagent");
	assert.match(pi.textSince(opened), /› 角色\s+scout/);
	assert.match(pi.textSince(opened), /otherfixture\/other-model（继承）/);
	await pi.step(down + enter, "筛选:");
	await pi.step("tracer-model", "testfixture/tracer-model");
	await pi.step(enter, "testfixture/tracer-model");
	await delay(80);
	await pi.step(down + enter, "继承思考档 (off)");
	await pi.step(down.repeat(3) + enter, "low（本次覆盖）");
	await pi.step(down.repeat(2) + enter, "manual child report");
	assert.deepEqual(pi.model.requests.map(({ model, reasoning_effort }) => [model, reasoning_effort]), [["tracer-model", "low"]]);
	assert.equal(readFileSync(pi.config, "utf8"), before);

	await pi.step(`/subagent Wait for cancellation${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(down.repeat(4) + enter, "╭─ 子任务运行中");
	const until = Date.now() + 3_500;
	while (requestCount < 2 && Date.now() < until) await delay(20);
	assert.equal(requestCount, 2);
	await pi.step(esc, "Subagent scout: cancelled");
	const closeDeadline = Date.now() + 3_500;
	while (!closed && Date.now() < closeDeadline) await delay(20);
	assert.ok(closed, "manual cancellation should close the child's request");
	assert.equal(pi.model.requests.length, 2, "manual results must not trigger a parent-model turn");
	// Pi creates a session file only when the first ordinary user or assistant message is appended.
	await pi.step(`Summarize the previous report${enter}`, "parent follow-up");
	assert.equal(pi.model.requests.length, 3);
	assert.match(JSON.stringify(pi.model.requests[2].messages), /manual child report/);
	await pi.quit();
	const entries = sessionEntries(pi.agentDir);
	const usage = entries.filter((entry) => entry.type === "usage" && entry.kind === "subagent");
	assert.equal(usage.length, 1);
	assert.equal(usage[0].model, "tracer-model");
	assert.equal(usage[0].usage.totalTokens, 25);
	const manual = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "subagent-result");
	assert.equal(manual.length, 2);
	assert.match(manual[0].content, /manual child report/);
	assert.equal(manual[1].details.status, "cancelled");
});

test("真实 TUI 手动派发在面板内编辑任务并保留角色选择", tuiTest, async (t) => {
	const pi = await terminal(t, (_body, { writeText }) => writeText("edited task report"));
	await pi.waitFor(setupHint);
	writeFile(pi.config, JSON.stringify({ defaults: { model: "otherfixture/other-model", thinkingLevel: "off" } }));
	await pi.step(`/subagent${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(enter, "planner");
	await pi.step(down.repeat(2) + enter, "reviewer");
	await delay(80);
	await pi.step(down.repeat(3) + enter, "Task for reviewer");
	await pi.step(`Edited task${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(down + enter, "edited task report");
	assert.equal(pi.model.requests.length, 1);
	assert.match(JSON.stringify(pi.model.requests[0].messages), /Edited task/);
	await pi.quit();
});

test("真实 TUI 手动任务超时后保留部分正文，父会话只记一次 usage", tuiTest, async (t) => {
	let requests = 0;
	const pi = await terminal(t, (_body, { callTool, writeDelta, writeText }) => {
		switch (++requests) {
			case 1: callTool("ls", { path: "." }); break;
			case 2: writeDelta("Manual partial report."); break;
			default: writeText("Parent received the report.");
		}
	});
	await pi.waitFor(setupHint);
	writeFile(pi.config, JSON.stringify({
		defaults: { model: "testfixture/tracer-model", thinkingLevel: "off" },
		timeouts: { idleMs: 1_250, maxRunMs: 6_000 },
	}));
	await pi.step(`/subagent Inspect the fixture${enter}`, "╭─ 手动派发 · /subagent");
	await pi.step(down.repeat(4) + enter, "╭─ 子任务运行中");
	await pi.waitFor("Manual partial report.");
	assert.equal(pi.model.requests.length, 2, "a timeout result must not trigger a parent turn");
	await pi.step(`Summarize the previous report${enter}`, "Parent received the report.");
	assert.match(JSON.stringify(pi.model.requests[2].messages), /Partial output:.*Manual partial report\./);
	await pi.quit();
	const entries = sessionEntries(pi.agentDir);
	const usage = entries.filter((entry) => entry.type === "usage" && entry.kind === "subagent");
	assert.deepEqual(usage.map((entry) => entry.usage.totalTokens), [30]);
	const report = entries.find((entry) => entry.customType === "subagent-result");
	assert.equal(report?.details.status, "timed-out");
	assert.deepEqual(report?.details.timeout, { kind: "idle", phase: "child" });
	assert.equal(report?.details.partial, true);
});
