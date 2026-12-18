import assert from "node:assert/strict";
import { test } from "node:test";
import { watchTaskTime, type TaskClock } from "../extensions/subagent/timeouts.ts";

function clockFixture() {
	let now = 0;
	const alarms = new Set<{ at: number; callback: () => void }>();
	const clock: TaskClock = {
		now: () => now,
		schedule(delayMs, callback) {
			const alarm = { at: now + delayMs, callback };
			alarms.add(alarm);
			return () => { alarms.delete(alarm); };
		},
	};
	return {
		clock,
		jump(target: number) { now = target; },
		reach(target: number) {
			while (true) {
				const next = [...alarms].sort((a, b) => a.at - b.at)[0];
				if (!next || next.at > target) break;
				now = next.at;
				alarms.delete(next);
				next.callback();
			}
			now = target;
		},
	};
}

test("超过提醒时长只通知一次，仍可以正常完成", () => {
	const time = clockFixture();
	let warned = 0;
	const watch = watchTaskTime({ warnMs: 90, idleMs: 300, maxRunMs: 900 }, {
		onWarning: () => { warned++; },
		onTimeout: () => assert.fail("a slow task has not timed out"),
	}, time.clock);
	watch.enter("child");
	time.reach(90);
	assert.equal(warned, 1);
	watch.childProgress();
	time.reach(97);
	assert.equal(watch.finish().elapsedMs, 97);
	time.reach(900);
	assert.equal(warned, 1);
});

test("阶段变化和有效子进展只推迟无进展时限", () => {
	const time = clockFixture();
	const expired: string[] = [];
	const watch = watchTaskTime({ warnMs: 90, idleMs: 300, maxRunMs: 900 }, {
		onWarning() {},
		onTimeout: ({ kind, phase }) => expired.push(`${kind}:${phase}`),
	}, time.clock);
	time.reach(150);
	watch.enter("child");
	time.reach(250);
	watch.childProgress();
	time.reach(549);
	watch.enter("child"); // A repeated stage report isn't progress.
	assert.deepEqual(expired, []);
	time.reach(550);
	assert.deepEqual(expired, ["idle:child"]);
	assert.deepEqual(watch.finish(), { elapsedMs: 550, longestQuietMs: 300, firstChildProgressMs: 100 });
});

test("持续进展不能推迟总上限，结束后不会再发提醒或超时", () => {
	const time = clockFixture();
	const expired: string[] = [];
	const watch = watchTaskTime({ warnMs: 1_000, idleMs: 300, maxRunMs: 900 }, {
		onWarning: () => assert.fail("warning must not fire after timeout"),
		onTimeout: ({ kind, phase }) => expired.push(`${kind}:${phase}`),
	}, time.clock);
	watch.enter("child");
	for (const at of [200, 400, 600, 800]) {
		time.reach(at);
		watch.childProgress();
	}
	time.reach(1_500);
	assert.deepEqual(expired, ["deadline:child"]);
	assert.equal(watch.finish().elapsedMs, 900);
});

test("迟到的活动不能续期；先取消则收尾期间不会再超时", () => {
	const time = clockFixture();
	const expired: string[] = [];
	const start = () => watchTaskTime({ warnMs: 90, idleMs: 300, maxRunMs: 900 }, {
		onWarning() {},
		onTimeout: ({ kind }) => expired.push(kind),
	}, time.clock);
	const late = start();
	late.enter("child");
	time.jump(300); // The event loop hasn't delivered the timer callback yet.
	late.childProgress();
	assert.deepEqual(expired, ["idle"]);
	const cancelled = start();
	time.reach(590);
	cancelled.finish();
	time.reach(2_000);
	assert.deepEqual(expired, ["idle"]);
});
