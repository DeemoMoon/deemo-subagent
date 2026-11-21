/**
 * 扩展装配的冒烟测试：确认 subagent 工具与 tool_result 钩子都注册了。
 *
 * 不调用 execute：那会 spawn 一个真实的 pi 子进程。
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import subagent from "../extensions/subagent/index.ts";

interface RegisteredTool {
	name: string;
	label?: string;
	description: string;
	parameters?: { properties?: Record<string, unknown> };
	execute: (...args: unknown[]) => Promise<unknown>;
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
