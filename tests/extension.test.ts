/**
 * 扩展装配的冒烟测试：确认 subagent 工具与 tool_result 钩子都注册了。
 *
 * 不调用 execute：那会 spawn 一个真实的 pi 子进程。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import subagent, { createLineAssembler } from "../extensions/subagent/index.ts";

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

/** 只做“不改变文本”的主题替身：断言纯文本行为。 */
interface ThemeStub {
	fg: (token: string, text: string) => string;
	bold: (text: string) => string;
}

const theme: ThemeStub = {
	fg: (_token: string, text: string) => text,
	bold: (text: string) => text,
};

const strip = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "");

/** 一条结果的底座（测试里只覆盖需要变化的字段）。 */
function makeResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		agent: "worker",
		agentSource: "user",
		task: "做点事",
		status: "completed",
		exitCode: 0,
		messages: [
			{ role: "assistant", content: [{ type: "text", text: "结论" }], stopReason: "stop" },
		],
		stderr: "",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 1 },
		...overrides,
	};
}

function renderText(view: ViewLike): string {
	return strip(view.render(120).join("\n"));
}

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
	test("注册 subagent 工具", () => {
		const { tools } = load();
		assert.deepEqual([...tools.keys()], ["subagent"]);
	});

	test("三种模式 + 作用域都在 schema 里", () => {
		const tool = load().tools.get("subagent");
		assert.ok(tool?.parameters?.properties);
		assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
			"agent",
			"agentScope",
			"chain",
			"confirmProjectAgents",
			"cwd",
			"task",
			"tasks",
		]);
	});

	test("description 说清三种模式与 agentScope", () => {
		const tool = load().tools.get("subagent");
		for (const keyword of ["single", "parallel", "chain", "agentScope"]) {
			assert.match(tool?.description ?? "", new RegExp(keyword));
		}
	});

	test("注册 tool_result 钩子（把 details.isError 转成运行时错误）", () => {
		const { handlers } = load();
		const handler = handlers.get("tool_result");
		assert.equal(typeof handler, "function");
		// 别的工具不该被这个钩子影响
		assert.equal(handler?.({ toolName: "bash", details: { isError: true } }), undefined);
		assert.deepEqual(handler?.({ toolName: "subagent", details: { isError: true } }), { isError: true });
		assert.equal(handler?.({ toolName: "subagent", details: { isError: false } }), undefined);
	});
});

describe("stdout 行组装：长行分多个 chunk 到达", () => {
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
		assembler.push("{\"type\":");
		assembler.push("\"message_end\"}");
		assembler.push("\n");
		assembler.push("{\"type\":\"message_end\"}\n");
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

describe("渲染：截断与占位符不能静默", () => {
	const renderCallArgs = {
		chain: [
			{ agent: "scout", task: "先调查现状" },
			{ agent: "worker", task: "基于 {previous} 写实现" },
		],
	};

	test("chain 预览把 {previous} 显示成可见的 [prev]", () => {
		const tool = load().tools.get("subagent");
		const text = renderText(tool!.renderCall(renderCallArgs, theme, {}));
		assert.ok(text.includes("[prev]"), `占位符应有可见标记：\n${text}`);
		assert.ok(!text.includes("{previous}"), `不该把原始占位符当正文显示：\n${text}`);
		assert.ok(text.includes("基于 [prev] 写实现"), `标记应在原位置：\n${text}`);
	});

	test("single：stopReason=length 显示 [truncated]（而不是当成功一样什么都不标）", () => {
		const tool = load().tools.get("subagent");
		for (const expanded of [false, true]) {
			const details = { mode: "single", results: [makeResult({ stopReason: "length" })], isError: false };
			const text = renderText(
				tool!.renderResult({ content: [{ type: "text", text: "" }], details }, { expanded }, theme, {}),
			);
			assert.ok(text.includes("[truncated]"), `expanded=${expanded} 应有截断标记：\n${text}`);
		}
	});

	test("chain：被截断的步骤也要标出来", () => {
		const tool = load().tools.get("subagent");
		const details = {
			mode: "chain",
			results: [makeResult({ step: 1 }), makeResult({ step: 2, stopReason: "length" })],
			isError: false,
		};
		const text = renderText(
			tool!.renderResult({ content: [{ type: "text", text: "" }], details }, { expanded: false }, theme, {}),
		);
		assert.ok(text.includes("[truncated]"), `链式视图应标出截断步骤：\n${text}`);
	});

	test("失败态仍然按 stopReason 标注（删掉死条件 !== \"end\" 后不回退）", () => {
		const tool = load().tools.get("subagent");
		const details = {
			mode: "single",
			results: [makeResult({ status: "failed", stopReason: "error", errorMessage: "boom" })],
			isError: true,
		};
		const text = renderText(
			tool!.renderResult({ content: [{ type: "text", text: "" }], details }, { expanded: false }, theme, {}),
		);
		assert.ok(text.includes("error"), text);
		assert.ok(text.includes("boom"), text);
	});

	test("展开态把半截 stdout 当证据露出来", () => {
		const tool = load().tools.get("subagent");
		const details = {
			mode: "single",
			results: [
				makeResult({
					status: "failed",
					messages: [],
					errorMessage: "Subagent produced no parseable output",
					unparsedOutput: '{"type":"message_end","message":{"role":"assistant","errorM',
				}),
			],
			isError: true,
		};
		const text = renderText(
			tool!.renderResult({ content: [{ type: "text", text: "" }], details }, { expanded: true }, theme, {}),
		);
		assert.ok(text.includes("Unparsed output:"), `展开态应显示半截输出：\n${text}`);
		assert.ok(text.includes("no parseable output"), text);
	});
});
