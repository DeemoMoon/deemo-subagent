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

async function terminal(t: TestContext, respond: ModelResponder, { cols = 120, otherModelId = "other-model" } = {}) {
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
		`stty cols ${cols} rows 38; exec pi --no-extensions --no-skills --no-mcp --no-context-files --no-approve --offline`,
		'--agent-dir "$PI_CODING_AGENT_DIR" --extension "$SUBAGENT_TEST_EXTENSION"',
		"--provider testfixture --model tracer-model --models testfixture/tracer-model",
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

test("真实 TUI 提示首次设置、用键盘补齐配置并保留角色、并发和时限", tuiTest, async (t) => {
	const pi = await terminal(t, (_body, { writeText }) => writeText("unexpected request"));
	await pi.waitFor(setupHint);
	assert.equal(existsSync(pi.config), false);
	await pi.step(`/subagent Read the project${enter}`, setupHint);
	const legacy = {
		roles: { reviewer: { thinkingLevel: "high" } }, limits: { maxTasks: 4, maxConcurrency: 2 },
		timeouts: { maxRunMs: 600_000 },
	};
	writeFile(pi.config, JSON.stringify(legacy));
	await pi.step(`/subagent-set${enter}`, "Shared defaults · not set");
	await pi.step(enter, "Shared defaults · Model");
	await pi.step("otherfixture", "otherfixture/other-model");
	await pi.step(enter, "Shared defaults · Thinking · otherfixture/other-model");
	await pi.step(enter, "Shared defaults · otherfixture/other-model · off");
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
	await pi.step(`/subagent-set${enter}`, "off (inherit)");
	await pi.step(down + enter, "scout · Model");
	const thinking = pi.mark();
	await pi.step(enter, "off (inherit)");
	assert.doesNotMatch(pi.textSince(thinking), /Inherit thinking \(off\)/);
	await pi.step("\t", "off (override)");
	await pi.step(enter, "Subagent settings");
	await pi.step(down.repeat(5) + enter, "Subagent settings saved.");
	assert.deepEqual(JSON.parse(readFileSync(pi.config, "utf8")).roles, { scout: { thinkingLevel: "off" } });

	await pi.step(`/subagent Inspect the fixture${enter}`, "Subagent · Role");
	const preview = pi.mark();
	await pi.step(enter, "Run task");
	assert.match(pi.textSince(preview), /off \(inherit\)/);
	assert.equal(pi.model.requests.length, 0, "preview does not start a task");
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
	await pi.step(`/subagent Read the local fixture${enter}`, "Subagent · Role");
	await pi.step(enter, "Run task");
	await pi.step(down.repeat(2) + enter, "scout · Model");
	await pi.step("tracer-model", "testfixture/tracer-model");
	await pi.step(enter, "scout · Thinking · testfixture/tracer-model");
	await pi.step(down.repeat(3) + enter, "Subagent · scout · testfixture/tracer-model · low");
	await pi.step(enter, "manual child report");
	assert.deepEqual(pi.model.requests.map(({ model, reasoning_effort }) => [model, reasoning_effort]), [["tracer-model", "low"]]);
	assert.equal(readFileSync(pi.config, "utf8"), before);

	await pi.step(`/subagent${enter}`, "Subagent · Role");
	await pi.step(enter, "Task for scout");
	await pi.step(`Wait for cancellation${enter}`, "Run task");
	await pi.step(enter, "Waiting for child Pi");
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
	await pi.step(`/subagent Inspect the fixture${enter}`, "Subagent · Role");
	await pi.step(enter, "Run task");
	await pi.step(enter, "Manual partial report.");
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
