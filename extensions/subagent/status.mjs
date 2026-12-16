/**
 * Shared status vocabulary for the Subagent Supervisor and Pi extension.
 *
 * Keeping the status sets in one module prevents the extension renderer,
 * Supervisor lifecycle, scheduler and retention sweep from drifting apart.
 */

export const ALL_STATUSES = Object.freeze([
	"queued",
	"running",
	"awaiting-approval",
	"suspended",
	"completed",
	"complete-with-limitations",
	"blocked",
	"failed",
	"cancelled",
	"timed-out",
	"orphaned",
]);

export const TERMINAL_STATUSES = Object.freeze(
	new Set([
		"completed",
		"complete-with-limitations",
		"blocked",
		"failed",
		"cancelled",
		"timed-out",
		"orphaned",
	]),
);

export const ACTIVE_STATUSES = Object.freeze(new Set(["queued", "running", "awaiting-approval"]));
export const LIVE_STATUSES = Object.freeze(new Set(["running", "queued", "awaiting-approval", "suspended"]));
export const KEEPALIVE_STATUSES = Object.freeze(new Set(["running", "awaiting-approval"]));
export const ERROR_STATUSES = Object.freeze(
	new Set(["blocked", "failed", "cancelled", "timed-out", "orphaned"]),
);
export const SUCCESS_STATUSES = Object.freeze(new Set(["completed", "complete-with-limitations"]));
export const WAITING_STATUSES = Object.freeze(new Set(["awaiting-approval", "suspended"]));
export const RECOVERABLE_STATUSES = Object.freeze(new Set(["suspended"]));

export function isTerminalStatus(status) {
	return typeof status === "string" && TERMINAL_STATUSES.has(status);
}

export function isSuccessStatus(status) {
	return typeof status === "string" && SUCCESS_STATUSES.has(status);
}

export function isErrorStatus(status) {
	return typeof status === "string" && ERROR_STATUSES.has(status);
}

export function statusColorToken(status) {
	if (isSuccessStatus(status)) return "success";
	if (status === "blocked" || status === "awaiting-approval" || status === "suspended") return "warning";
	if (status === "running" || status === "queued") return "accent";
	return "error";
}
