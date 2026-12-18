import assert from "node:assert/strict";
import { test } from "node:test";
import { createChildEvents, type ChildActivity } from "../extensions/subagent/child-events.ts";

const lines = (...events: object[]) => events.map((event) => JSON.stringify(event) + "\n").join("");
const usage = (input: number, output: number, cacheRead: number) => ({
	input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});
const messageEnd = (text: string, stopReason = "stop", used?: ReturnType<typeof usage>) => ({
	type: "message_end", message: { role: "assistant", content: text ? [{ type: "text", text }] : [], stopReason, usage: used },
});
const settled = { type: "agent_settled", aborted: false };

test("Task Result 保留跨 JSONL 块正文中的 Unicode 行分隔符", () => {
	let progress = 0;
	const events = createChildEvents({ writable: false, onProgress: () => { progress++; } });
	const body = "First\u2028second\u2029third";
	const answer = lines(messageEnd(body));
	const split = answer.indexOf("\u2028");
	events.push(answer.slice(0, split));
	assert.equal(progress, 0);
	events.push(answer.slice(split) + "not JSON\n" + lines(settled));
	assert.equal(progress, 1);
	assert.deepEqual(events.finish({ code: 0, stderr: "" }).outcome, { status: "completed", output: body });
});

test("Task Progress 只发布获准文件动作，不因重放续期，也不泄漏参数", () => {
	let progress = 0;
	const activity: ChildActivity[] = [];
	const events = createChildEvents({ writable: false, onProgress: () => { progress++; }, onActivity: (value) => activity.push(value) });
	const start = { type: "tool_execution_start", toolName: "grep", toolCallId: "find-1", args: { path: "src", pattern: "private" } };
	const end = { type: "tool_execution_end", toolName: "grep", toolCallId: "find-1", isError: false, result: { content: [] } };
	events.push(lines(start, start, end, end, start, { ...start, toolName: "write", toolCallId: "write-1" },
		{ ...start, toolCallId: "find-2", args: { path: "/hidden/absolute" } }));
	assert.equal(progress, 3);
	assert.deepEqual(activity, [
		{ current: { tool: "grep", target: "src" } },
		{ recent: { tool: "grep", target: "src", status: "completed" } },
		{ current: { tool: "grep" }, recent: { tool: "grep", target: "src", status: "completed" } },
	]);
});

test("同一输出块中同步取消后保留正文和 Task Usage，不再发布 Task Progress", () => {
	const controller = new AbortController();
	const activity: ChildActivity[] = [];
	let progress = 0;
	const events = createChildEvents({ writable: false, signal: controller.signal,
		onProgress: () => { progress++; controller.abort(); }, onActivity: (value) => activity.push(value) });
	const start = { type: "message_start", message: { role: "assistant" } };
	events.push(lines(start,
		{ type: "message_update", assistantMessageEvent: { type: "start" }, usage: usage(2, 0, 2) },
		messageEnd("", "toolUse", usage(6, 2, 4)),
		start,
		{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Partial" } },
		{ type: "tool_execution_start", toolName: "ls", toolCallId: "late", args: { path: "src" } },
		{ type: "message_update", assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "Partial answer" }, usage: usage(12, 8, 8) },
		messageEnd("", "stop", usage(0, 0, 0)), settled));
	const result = events.finish({ code: null, stderr: "", stopOutcome: { status: "cancelled" } });
	assert.equal(progress, 1);
	assert.deepEqual(activity, [
		{ usage: { ...usage(2, 0, 2), cacheHitRate: 0.5 } },
		{ usage: { ...usage(6, 2, 4), cacheHitRate: 0.4 } },
	]);
	assert.deepEqual(result, { outcome: { status: "cancelled", usage: { ...usage(18, 10, 12), cacheHitRate: 0.4 } }, observedOutput: "Partial answer" });
});
