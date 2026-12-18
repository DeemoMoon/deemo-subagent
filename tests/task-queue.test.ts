import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskQueue } from "../extensions/subagent/task-queue.ts";

test("Task Queue: 取消等待释放名额，剩余等待者按 FIFO 接过槽位", async () => {
	const queue = createTaskQueue();
	const limits = { maxTasks: 4, maxConcurrency: 1 };
	const admit = () => {
		const admission = queue.tryAdmit(limits);
		assert.ok(admission);
		return admission;
	};
	const neverAborted = new AbortController().signal;
	const running = admit();
	assert.equal(running.takeSlot(neverAborted, () => assert.fail("an available slot must not queue")), true);
	const controller = new AbortController();
	const cancelled = admit();
	const cancelledSlot = cancelled.takeSlot(controller.signal, () => {});
	const first = admit();
	const second = admit();
	const order: string[] = [];
	const firstSlot = Promise.resolve(first.takeSlot(neverAborted, () => {})).then((ok) => { if (ok) order.push("first"); });
	const secondSlot = Promise.resolve(second.takeSlot(neverAborted, () => {})).then((ok) => { if (ok) order.push("second"); });
	assert.equal(queue.tryAdmit(limits), undefined);
	controller.abort();
	assert.equal(await cancelledSlot, false);
	cancelled.release();
	const replacement = admit();
	assert.equal(queue.tryAdmit(limits), undefined);
	const replacementSlot = Promise.resolve(replacement.takeSlot(neverAborted, () => {})).then((ok) => { if (ok) order.push("replacement"); });

	running.release();
	await firstSlot;
	assert.deepEqual(order, ["first"]);
	first.release();
	await secondSlot;
	assert.deepEqual(order, ["first", "second"]);
	second.release();
	await replacementSlot;
	assert.deepEqual(order, ["first", "second", "replacement"]);
	replacement.release();
});
