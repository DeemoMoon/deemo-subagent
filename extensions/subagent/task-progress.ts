import type { ChildActivity } from "./child-events.ts";
import type { ActivePhase } from "./timeouts.ts";

export type TaskProgress = ChildActivity & {
	role: string;
	status: "queued" | "running";
	phase: "queued" | ActivePhase;
	model: string;
	thinkingLevel: string;
	slow?: true;
};

/** Select what to show before either view attaches its own wording. */
export function selectTaskAction({ current, recent }: ChildActivity = {}) {
	const action = current ?? recent;
	return action && {
		label: action.target ? `${action.tool} ${action.target}` : action.tool,
		status: current ? undefined : recent?.status,
	};
}

export function formatCacheHitRate(rate?: number): string {
	return rate === undefined ? "n/a" : `${Math.round(rate * 100)}%`;
}
