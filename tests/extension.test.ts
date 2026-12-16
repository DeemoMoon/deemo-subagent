/**
 * 扩展装配的冒烟测试：确认新的 Pi-native subagent 工具边界与 RPC 行解析。
 *
 * 不在这里跑真实任务：真实 Supervisor + Pi RPC 的端到端链路在
 * pi-rpc-tracer.test.ts 里通过公开工具 seam 验证。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import subagent from "../extensions/subagent/index.ts";
import { createLineAssembler } from "../extensions/subagent/line.ts";

interface RegisteredTool {
	name: string;
	label?: string;
	description: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<unknown>;
	renderCall: (args: Record<string, unknown>, theme: ThemeStub, context: unknown) => ViewLike;
	renderResult: (
		result: unknown,
		options: { expanded: boolean },
		theme: ThemeStub,
		context: unknown,
	) => ViewLike;
}

interface ViewLike {
	render(width: number): string[];
}

interface ThemeStub {
	fg: (token: string, text: string) => string;
	bold: (text: string) => string;
}

const theme: ThemeStub = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
};

const strip = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

function load(): {
	tools: Map<string, RegisteredTool>;
	handlers: Map<string, (...args: unknown[]) => unknown>;
} {
	const tools = new Map<string, RegisteredTool>();
	const handlers = new Map<string, (...args: unknown[]) => unknown>();
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.set(tool.name, tool),
		registerCommand: () => undefined,
		on: (event: string, handler: (...args: unknown[]) => unknown) => handlers.set(event, handler),
	};
	subagent(pi as never);
	return { tools, handlers };
}

describe("subagent 装配", () => {
	test("注册新的 subagent 工具（不再使用旧 single/parallel/chain schema）", () => {
		const { tools } = load();
		assert.deepEqual([...tools.keys()], ["subagent", "subagent_apply"]);
		const tool = tools.get("subagent");
		assert.ok(tool?.parameters?.properties);
		assert.deepEqual(
			Object.keys(tool.parameters.properties).sort(),
			[
				"action",
				"bundle",
				"capabilities",
				"capability",
				"commit",
				"dependsOn",
				"depth",
				"invariants",
				"model",
				"parentRunId",
				"parentTaskId",
				"pin",
				"provider",
				"references",
				"resultContract",
				"retentionDays",
				"retentionMs",
				"reviewScope",
				"role",
				"runId",
				"summaryOnly",
				"target",
				"task",
				"taskId",
				"timeoutMs",
			],
		);
		const actionSchema = (tool?.parameters?.properties as any)?.action;
		const actionValues = actionSchema?.enum ?? actionSchema?.anyOf?.flatMap((item: any) => item?.enum ?? []) ?? [];
		for (const undocumented of ["summary", "summaryOnly"]) {
			assert.equal(actionValues.includes(undocumented), false, `未文档化 action alias ${undocumented} 不应暴露`);
		}
		for (const oldField of [
			"agent",
			"tasks",
			"chain",
			"agentScope",
			"confirmProjectAgents",
			"cwd",
			"delegationDepth",
			"candidateCommit",
			"targetTaskId",
			"targetRunId",
			"pinned",
			"timeout",
			"retentionMode",
		]) {
			assert.equal(oldField in tool.parameters.properties, false, `旧参数 ${oldField} 不应留在新契约里`);
		}
	});

	test("注册 subagent_apply 工具并暴露 promote/integrate/cleanup", () => {
		const tool = load().tools.get("subagent_apply");
		assert.ok(tool?.parameters?.properties);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
			"action",
			"mode",
			"runId",
			"summaryOnly",
			"target",
			"taskId",
		]);
		for (const action of ["promote", "integrate", "cleanup"]) {
			assert.match(tool?.description ?? "", new RegExp(action));
		}
	});

	test("description 说明 run/start/status/await/list 与 Result Card", () => {
		const tool = load().tools.get("subagent");
		for (const action of ["providers", "run", "review", "start", "status", "await", "list"]) {
			assert.match(tool?.description ?? "", new RegExp(action));
		}
		assert.match(tool?.description ?? "", /Result Card/i);
		assert.match(tool?.description ?? "", /Provider Registry/i);
	});

	test("tool_result 钩子把非完成态结果标为运行时错误，不影响其他工具", () => {
		const { handlers } = load();
		const handler = handlers.get("tool_result");
		assert.equal(typeof handler, "function");
		assert.equal(handler?.({ toolName: "bash", details: { status: "blocked" } }), undefined);
		assert.equal(handler?.({ toolName: "subagent", details: { status: "completed" } }), undefined);
		assert.equal(handler?.({ toolName: "subagent", details: { status: "running" } }), undefined);
		assert.deepEqual(handler?.({ toolName: "subagent", details: { status: "blocked" } }), { isError: true });
		assert.deepEqual(handler?.({ toolName: "subagent", details: { status: "failed" } }), { isError: true });
	});

	test("renderCall/renderResult 展示角色、任务与 Result Card 状态", () => {
		const tool = load().tools.get("subagent");
		const callText = strip(
			tool!.renderCall({ action: "run", role: "scout", task: "检查仓库结构" }, theme, {}).render(120).join("\n"),
		);
		assert.match(callText, /scout/);
		assert.match(callText, /检查仓库结构/);

		const card = {
			taskId: "task-1",
			runId: "run-1",
			status: "completed",
			role: "scout",
			result: { output: "fixture-alpha-42" },
			validation: { passed: true, evidence: [] },
			limitations: [],
			nextActions: [],
		};
		const resultText = strip(
			tool!
				.renderResult({ content: [{ type: "text", text: JSON.stringify(card) }], details: card }, { expanded: false }, theme, {})
				.render(120)
				.join("\n"),
		);
		assert.match(resultText, /completed/);
		assert.match(resultText, /scout/);
		assert.match(resultText, /task-1/);
	});
});

describe("RPC stdout 行组装：长行分多个 chunk 到达", () => {
	function collect() {
		const lines: string[] = [];
		const assembler = createLineAssembler((line) => lines.push(line));
		return { lines, assembler };
	}

	test("一条 JSON 被切成很多 chunk：只成一行，内容不丢不改", () => {
		const { lines, assembler } = collect();
		const json = JSON.stringify({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "x".repeat(50_000) }] },
		});
		for (let i = 0; i < json.length; i += 997) assembler.push(json.slice(i, i + 997));
		assert.deepEqual(lines, [], "没有换行前不该凭空吐出一行（半截 JSON 不能提前送去解析）");
		assembler.push("\n");
		assert.equal(lines.length, 1);
		assert.equal(lines[0], json);
		assert.deepEqual(JSON.parse(lines[0]), JSON.parse(json));
	});

	test("一个 chunk 里的多行按顺序送出，尾巴留到下一次", () => {
		const { lines, assembler } = collect();
		assembler.push("a\nb\npart");
		assert.deepEqual(lines, ["a", "b"]);
		assert.equal(assembler.pending(), "part");
		assembler.push("ial\nc\n");
		assert.deepEqual(lines, ["a", "b", "partial", "c"]);
		assert.equal(assembler.pending(), "");
	});

	test("跨 chunk 的行不会被重复送出", () => {
		const { lines, assembler } = collect();
		assembler.push('{"type":');
		assembler.push('"message_end"}');
		assembler.push("\n");
		assembler.push('{"type":"message_end"}\n');
		assert.equal(lines.length, 2);
		assert.deepEqual(lines, ['{"type":"message_end"}', '{"type":"message_end"}']);
	});

	test("pending() 只报未完成的尾巴（close 时靠它兜住半截行）", () => {
		const { lines, assembler } = collect();
		assembler.push("full\n");
		assert.equal(assembler.pending(), "");
		assembler.push('{"type":"message_end","message":{"role":"assist');
		assert.equal(lines.length, 1);
		assert.match(assembler.pending(), /^\{"type":"message_end"/);
	});
});
