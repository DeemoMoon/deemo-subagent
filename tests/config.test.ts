import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	ConfigError,
	DEFAULT_LIMITS,
	THINKING_LEVELS,
	loadSubagentConfig,
	parseSubagentConfig,
	resolveChoice,
	splitModelRef,
} from "../extensions/subagent/config.ts";

const ROLES = ["scout", "planner", "reviewer", "researcher", "implementer"];
const parse = (value: unknown) => parseSubagentConfig(JSON.stringify(value), ROLES, "cfg");

test("accepts a per-role model and thinking level", () => {
	assert.deepEqual(parse({ roles: { reviewer: { model: "workbuddy/x", thinkingLevel: "high" } } }), {
		roles: { reviewer: { model: "workbuddy/x", thinkingLevel: "high" } },
		limits: DEFAULT_LIMITS,
	});
});

test("accepts custom task and concurrency limits", () => {
	assert.deepEqual(parse({ limits: { maxTasks: 9, maxConcurrency: 2 } }), {
		roles: {},
		limits: { maxTasks: 9, maxConcurrency: 2 },
	});
	assert.deepEqual(parse({ limits: { maxConcurrency: 1 } }), {
		roles: {},
		limits: { maxTasks: 6, maxConcurrency: 1 },
	});
});

test("missing or empty config means every role inherits and default limits", () => {
	assert.deepEqual(parseSubagentConfig("", ROLES, "cfg"), { roles: {}, limits: DEFAULT_LIMITS });
	assert.deepEqual(parse({}), { roles: {}, limits: DEFAULT_LIMITS });
	assert.deepEqual(parse({ roles: {} }), { roles: {}, limits: DEFAULT_LIMITS });
	assert.deepEqual(parse({ limits: {} }), { roles: {}, limits: DEFAULT_LIMITS });
});

test("an absent file is not an error", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-config-"));
	try {
		assert.deepEqual(loadSubagentConfig(join(dir, "subagent.json"), ROLES), { roles: {}, limits: DEFAULT_LIMITS });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects unknown keys, roles and malformed values", () => {
	const cases: Array<[string, () => unknown]> = [
		["invalid JSON", () => parseSubagentConfig("{", ROLES, "cfg")],
		["not an object", () => parseSubagentConfig("[]", ROLES, "cfg")],
		["unknown top key", () => parse({ agents: {} })],
		["roles not an object", () => parse({ roles: [] })],
		["limits not an object", () => parse({ limits: [] })],
		["unknown limits key", () => parse({ limits: { max: 2 } })],
		["maxTasks not positive", () => parse({ limits: { maxTasks: 0 } })],
		["maxConcurrency not integer", () => parse({ limits: { maxConcurrency: 1.5 } })],
		["maxConcurrency exceeds maxTasks", () => parse({ limits: { maxTasks: 2, maxConcurrency: 3 } })],
		["unknown role", () => parse({ roles: { nobody: { model: "a/b" } } })],
		["entry not an object", () => parse({ roles: { scout: "a/b" } })],
		["unknown entry key", () => parse({ roles: { scout: { models: "a/b" } } })],
		["model not a string", () => parse({ roles: { scout: { model: 1 } } })],
		["model without provider", () => parse({ roles: { scout: { model: "tracer-model" } } })],
		["model with empty id", () => parse({ roles: { scout: { model: "provider/" } } })],
		["bad thinking level", () => parse({ roles: { scout: { thinkingLevel: "extreme" } } })],
		["empty selection", () => parse({ roles: { scout: {} } })],
	];
	for (const [label, run] of cases) {
		assert.throws(run, (error) => error instanceof ConfigError && error.message.startsWith("cfg"), label);
	}
});

test("error messages point at the offending location", () => {
	assert.throws(
		() => parse({ roles: { scout: { model: "nope" } } }),
		/roles\.scout\.model: expected "provider\/model-id"/,
	);
	assert.throws(() => parse({ roles: { nobody: {} } } as unknown), /roles\.nobody: unknown role/);
	assert.throws(() => parse({ limits: { maxTasks: "6" } }), /limits\.maxTasks: expected a positive integer/);
	assert.throws(() => parse({ limits: { maxTasks: 2, maxConcurrency: 3 } }), /limits\.maxConcurrency: must not exceed limits\.maxTasks/);
});

test("splitModelRef splits only on the first slash", () => {
	assert.deepEqual(splitModelRef("openrouter/anthropic/claude"), { provider: "openrouter", modelId: "anthropic/claude" });
});

test("resolveChoice: inherit, override, thinking-only", () => {
	assert.deepEqual(resolveChoice(undefined, "high"), { thinkingLevel: "high" });
	assert.deepEqual(resolveChoice({ model: "p/m" }, "high"), { modelRef: "p/m" });
	assert.deepEqual(resolveChoice({ model: "p/m", thinkingLevel: "low" }, "high"), { modelRef: "p/m", thinkingLevel: "low" });
	assert.deepEqual(resolveChoice({ thinkingLevel: "minimal" }, "high"), { thinkingLevel: "minimal" });
	assert.deepEqual(resolveChoice({}, "high"), { thinkingLevel: "high" });
});

test("thinking levels match the Pi CLI", () => {
	assert.deepEqual([...THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("loads a valid file from disk", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagent-config-"));
	try {
		const path = join(dir, "subagent.json");
		writeFileSync(path, JSON.stringify({ roles: { scout: { model: "p/m" } } }));
		assert.deepEqual(loadSubagentConfig(path, ROLES), { roles: { scout: { model: "p/m" } }, limits: DEFAULT_LIMITS });
		writeFileSync(path, JSON.stringify({ roles: { ghost: { model: "p/m" } } }));
		assert.throws(() => loadSubagentConfig(path, ROLES), new RegExp(`${path}: roles\\.ghost`));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
