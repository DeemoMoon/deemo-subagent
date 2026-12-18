import assert from "node:assert/strict";
import { test } from "node:test";
import { taskValidationError } from "../extensions/subagent/task.ts";

test("task validation accepts the limit and rejects blank, oversized and NUL-containing text", () => {
	assert.equal(taskValidationError("x".repeat(16_000)), undefined);
	for (const task of ["", " \t\n ", "x".repeat(16_001), "read\0file"]) {
		assert.match(taskValidationError(task) ?? "", /nonempty task of at most 16000 characters without NUL bytes/);
	}
});
