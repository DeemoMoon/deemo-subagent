import type { Limits } from "./config.ts";

/** In-memory queue for one parent Pi. Release each admission once, including cancelled waiters. */
export function createTaskQueue() {
	let outstanding = 0;
	let running = 0;
	const waiters: Array<() => void> = [];

	return {
		tryAdmit({ maxTasks, maxConcurrency }: Limits) {
			if (outstanding >= maxTasks) return;
			outstanding++;
			let hasSlot = false;
			const acquire = () => { hasSlot = true; running++; };
			return {
				takeSlot(signal: AbortSignal, onQueued: () => void): true | Promise<boolean> {
					if (running < maxConcurrency) {
						acquire();
						return true;
					}
					onQueued();
					return new Promise((resolve) => {
						const grant = () => {
							signal.removeEventListener("abort", abort);
							acquire();
							resolve(true);
						};
						const abort = () => {
							const index = waiters.indexOf(grant);
							if (index >= 0) waiters.splice(index, 1);
							signal.removeEventListener("abort", abort);
							resolve(false);
						};
						waiters.push(grant);
						if (signal.aborted) abort();
						else signal.addEventListener("abort", abort, { once: true });
					});
				},
				release() {
					if (hasSlot) {
						running--;
						// Hand off an existing slot without reapplying a later task's limits.
						waiters.shift()?.();
					}
					outstanding--;
				},
			};
		},
	};
}
