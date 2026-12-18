export const MAX_TIMER_MS = 2_147_483_647;

export type ActivePhase = "preparing" | "creating-worktree" | "child" | "creating-candidate";
export type TimeoutKind = "idle" | "deadline";
export type TaskTiming = { elapsedMs: number; longestQuietMs: number; firstChildProgressMs?: number };
export type TaskTimeout = { kind: TimeoutKind; phase: ActivePhase };
export type TimeoutSettings = { idleMs?: number; maxRunMs?: number };
type Policy = Required<TimeoutSettings> & { warnMs: number };

export function isTimerMs(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_TIMER_MS;
}

export function taskTimeoutPolicy(settings?: TimeoutSettings): Policy {
	const env = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	return {
		warnMs: 90_000,
		idleMs: settings?.idleMs ?? 300_000,
		maxRunMs: isTimerMs(env) ? env : settings?.maxRunMs ?? 900_000,
	};
}

export type TaskClock = { now(): number; schedule(delayMs: number, callback: () => void): () => void };
const monotonicClock: TaskClock = {
	now: () => performance.now(),
	schedule(delayMs, callback) {
		const timer = setTimeout(callback, Math.ceil(delayMs));
		return () => clearTimeout(timer);
	},
};

/** Start after taking a slot. Phase changes and child events renew only the idle allowance. */
export function watchTaskTime(
	policy: Policy,
	{ onWarning, onTimeout }: { onWarning(): void; onTimeout(timeout: TaskTimeout): void },
	clock = monotonicClock,
) {
	const started = clock.now();
	const warningAt = started + policy.warnMs;
	const deadline = started + policy.maxRunMs;
	let phase: ActivePhase = "preparing";
	let quietSince = started;
	let longestQuiet = 0;
	let childStarted: number | undefined;
	let firstChildProgress: number | undefined;
	let cancelTimer: (() => void) | undefined;
	let stopped: TaskTiming | undefined;
	let warned = false;

	function finish(at = clock.now()): TaskTiming {
		if (stopped) return stopped;
		cancelTimer?.();
		stopped = {
			elapsedMs: Math.round(at - started),
			longestQuietMs: Math.round(Math.max(longestQuiet, at - quietSince)),
			...(firstChildProgress !== undefined ? { firstChildProgressMs: Math.round(firstChildProgress) } : {}),
		};
		return stopped;
	}

	function expire(at: number): boolean {
		if (stopped) return true;
		const idleAt = quietSince + policy.idleMs;
		if (at < Math.min(idleAt, deadline)) return false;
		finish(at);
		onTimeout({ kind: deadline <= idleAt ? "deadline" : "idle", phase });
		return true;
	}

	function schedule(at: number) {
		if (stopped) return;
		const wakeAt = Math.min(deadline, quietSince + policy.idleMs, warned ? Infinity : warningAt);
		cancelTimer = clock.schedule(Math.max(0, wakeAt - at), () => {
			const now = clock.now();
			if (expire(now)) return;
			if (!warned && now >= warningAt) {
				warned = true;
				onWarning();
			}
			schedule(clock.now());
		});
	}

	function advance(at: number) {
		longestQuiet = Math.max(longestQuiet, at - quietSince);
		quietSince = at;
		// An earlier wakeup is harmless; it recomputes idle against quietSince.
	}

	schedule(started);
	return {
		enter(next: ActivePhase) {
			const now = clock.now();
			if (expire(now) || next === phase) return;
			phase = next;
			if (next === "child") childStarted = now;
			advance(now);
		},
		childProgress() {
			const now = clock.now();
			if (expire(now) || childStarted === undefined || phase !== "child") return;
			firstChildProgress ??= now - childStarted;
			advance(now);
		},
		check: () => { expire(clock.now()); },
		finish: () => finish(),
	};
}
