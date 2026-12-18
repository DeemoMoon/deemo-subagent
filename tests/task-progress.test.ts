import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCacheHitRate, selectTaskAction } from "../extensions/subagent/task-progress.ts";

test("Task Progress 优先呈现当前动作，没有当前动作才显示最近动作", () => {
	const recent = { tool: "grep", status: "failed" } as const;
	assert.deepEqual(selectTaskAction({ current: { tool: "read", target: "src/main.ts" }, recent }),
		{ label: "read src/main.ts", status: undefined });
	assert.deepEqual(selectTaskAction({ recent }), { label: "grep", status: "failed" });
	assert.equal(selectTaskAction(), undefined);
});

test("Task Progress 区分没有缓存命中率和命中率为零，并按整数百分比显示", () => {
	assert.equal(formatCacheHitRate(), "n/a");
	assert.equal(formatCacheHitRate(0), "0%");
	assert.equal(formatCacheHitRate(0.426), "43%");
});
