import type { Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export type UsageSummary = Usage & { cacheHitRate?: number };
export type Outcome = {
	status: "completed" | "failed" | "cancelled" | "timed-out";
	output?: string;
	reason?: string;
	usage?: UsageSummary;
};

// Observed text is kept separately so only the parent can attach it to a timed-out task.
export type ChildResult = { outcome: Outcome; observedOutput?: string };

const READ_TOOLS = ["read", "grep", "find", "ls"] as const;
const WRITE_TOOLS = ["edit", "write"] as const;
type Activity = { tool: typeof READ_TOOLS[number] | typeof WRITE_TOOLS[number]; target?: string };
export type ChildActivity = { current?: Activity; recent?: Activity & { status: "completed" | "failed" }; usage?: UsageSummary };

const MAX_RESULT_CHARS = 50_000;
export const CHILD_ERROR_LIMIT = 2_000;

// The only child argument shown in progress is a filtered path hint.
// It does not tell consumers whether the child validated or used that path.
function displayTarget(value: unknown): string | undefined {
	if (typeof value !== "string" || !value.trim() || value.length > 160) return;
	if (/^[~@/]|[:\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return;
	if (value.split("/").some((part) => part === ".." || part.toLowerCase() === ".git")) return;
	return value;
}

function addUsage(total: Usage | undefined, next: Usage): Usage {
	if (!total) return { ...next, cost: { ...next.cost } };
	return {
		input: total.input + next.input,
		output: total.output + next.output,
		cacheRead: total.cacheRead + next.cacheRead,
		cacheWrite: total.cacheWrite + next.cacheWrite,
		...(total.cacheWrite1h !== undefined || next.cacheWrite1h !== undefined ? { cacheWrite1h: (total.cacheWrite1h ?? 0) + (next.cacheWrite1h ?? 0) } : {}),
		...(total.reasoning !== undefined || next.reasoning !== undefined ? { reasoning: (total.reasoning ?? 0) + (next.reasoning ?? 0) } : {}),
		...(total.imageOutput !== undefined || next.imageOutput !== undefined ? { imageOutput: (total.imageOutput ?? 0) + (next.imageOutput ?? 0) } : {}),
		totalTokens: total.totalTokens + next.totalTokens,
		cost: {
			input: total.cost.input + next.cost.input,
			output: total.cost.output + next.cost.output,
			cacheRead: total.cost.cacheRead + next.cost.cacheRead,
			cacheWrite: total.cost.cacheWrite + next.cost.cacheWrite,
			total: total.cost.total + next.cost.total,
			...(total.cost.totalFromProvider !== undefined || next.cost.totalFromProvider !== undefined
				? { totalFromProvider: total.cost.totalFromProvider === true && next.cost.totalFromProvider === true }
				: {}),
		},
	};
}

function summarizeUsage(usage: Usage): UsageSummary {
	const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
	return { ...usage, ...(prompt > 0 ? { cacheHitRate: usage.cacheRead / prompt } : {}) };
}

function hasUsage(usage: Usage | undefined): usage is Usage {
	return !!usage && (usage.input > 0 || usage.output > 0 || usage.cacheRead > 0 || usage.cacheWrite > 0 || usage.totalTokens > 0);
}

function createUsageTracker() {
	let completedUsage: Usage | undefined;
	let currentUsage: Usage | undefined;
	let sawUsage = false;
	return {
		resetCurrent() {
			currentUsage = undefined;
		},
		applyUpdate(value: unknown): boolean {
			if (!hasUsage(value as Usage | undefined)) return false;
			currentUsage = value as Usage;
			sawUsage = true;
			return true;
		},
		complete(value: Usage): boolean {
			const final = hasUsage(value) ? value : currentUsage;
			currentUsage = undefined;
			if (!final) return false;
			completedUsage = addUsage(completedUsage, final);
			sawUsage = true;
			return true;
		},
		total(): UsageSummary | undefined {
			let total = completedUsage;
			if (currentUsage) total = addUsage(total, currentUsage);
			return sawUsage && total ? summarizeUsage(total) : undefined;
		},
	};
}

function createStreamText() {
	const blocks = new Map<number, string>();
	let size = 0;
	return {
		clear() { blocks.clear(); size = 0; },
		update(index: number, text: string, replace: boolean) {
			const previous = blocks.get(index) ?? "";
			if (!text && !replace) return;
			const keep = text.slice(0, MAX_RESULT_CHARS - size + (replace ? previous.length : 0));
			const block = replace ? keep : previous + keep;
			size += block.length - previous.length;
			if (block) blocks.set(index, block);
			else blocks.delete(index);
		},
		text() {
			return [...blocks].sort(([a], [b]) => a - b).map(([, block]) => block).join("\n").trim().slice(0, MAX_RESULT_CHARS);
		},
	};
}

export type ChildEventOptions = {
	writable: boolean;
	signal?: AbortSignal;
	onActivity?: (activity: ChildActivity) => void;
	onProgress?: () => void;
};

type ChildExit = { code: number | null; stderr: string; spawnError?: string; stopOutcome?: Outcome };

/** Consume LF-terminated Pi JSONL from one child; the caller owns pipe limits and process exit. */
export function createChildEvents({ writable, signal, onActivity, onProgress }: ChildEventOptions) {
	const allowedTools = new Set<string>([...READ_TOOLS, ...(writable ? WRITE_TOOLS : [])]);
	const activeTools = new Map<string, Activity>();
	const seenToolCalls = new Set<string>();
	const usageTracker = createUsageTracker();
	const streamed = createStreamText();
	const pendingLine: string[] = [];
	let recent: ChildActivity["recent"];
	let lastActivity = "";
	let lastAssistant: { text: string; stopReason?: string; errorMessage?: string } | undefined;
	let lastNonemptyAnswer: string | undefined;
	let settled = false;

	function publishActivity() {
		const current = [...activeTools.values()].at(-1);
		const usage = usageTracker.total();
		const activity: ChildActivity = { ...(current ? { current } : {}), ...(recent ? { recent } : {}), ...(usage ? { usage } : {}) };
		const key = JSON.stringify(activity);
		if (key === lastActivity || signal?.aborted) return;
		lastActivity = key;
		onActivity?.(activity);
	}

	const progress = () => { if (!signal?.aborted) onProgress?.(); };
	function handleLine(line: string) {
		let event: JsonAgentSessionEvent | null;
		try { event = JSON.parse(line); } catch { return; }
		// After abort, drain message records without publishing progress or actions.
		switch (event?.type) {
			case "tool_execution_start": {
				if (signal?.aborted || !allowedTools.has(event.toolName) || seenToolCalls.has(event.toolCallId)) break;
				seenToolCalls.add(event.toolCallId);
				const target = displayTarget(event.args?.path);
				activeTools.set(event.toolCallId, { tool: event.toolName as Activity["tool"], ...(target ? { target } : {}) });
				progress();
				publishActivity();
				break;
			}
			case "tool_execution_end": {
				const ended = activeTools.get(event.toolCallId);
				if (signal?.aborted || !ended) break;
				activeTools.delete(event.toolCallId);
				recent = { ...ended, status: event.isError ? "failed" : "completed" };
				progress();
				publishActivity();
				break;
			}
			case "message_start":
				if (event.message.role === "assistant") {
					usageTracker.resetCurrent();
					streamed.clear();
				}
				break;
			case "message_update": {
				const update = event.assistantMessageEvent;
				if (update.type === "text_delta") streamed.update(update.contentIndex, update.delta, false);
				else if (update.type === "text_end") streamed.update(update.contentIndex, update.content, true);
				if ((update.type === "text_delta" || update.type === "thinking_delta" || update.type === "toolcall_delta") && update.delta.length) progress();
				if (usageTracker.applyUpdate(event.usage)) publishActivity();
				break;
			}
			case "message_end": {
				if (event.message.role !== "assistant") break;
				const { content, stopReason, errorMessage, usage } = event.message;
				const text = content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim().slice(0, MAX_RESULT_CHARS);
				lastAssistant = { text, stopReason, errorMessage };
				// An aborted/failed provider can end with an empty snapshot despite having emitted text deltas.
				const observed = text || ((signal?.aborted || stopReason === "aborted" || stopReason === "error") ? streamed.text() : undefined);
				if (observed) lastNonemptyAnswer = observed;
				streamed.clear();
				if (text || content.some((part) => part.type === "toolCall" && allowedTools.has(part.name))) progress();
				if (usageTracker.complete(usage)) publishActivity();
				break;
			}
			case "agent_settled":
				settled = !event.aborted;
				break;
		}
	}

	return {
		push(chunk: string) {
			// Unicode separators can occur inside JSON strings; only LF ends a record.
			const records = chunk.split("\n");
			if (records.length === 1) {
				pendingLine.push(chunk);
				return;
			}
			pendingLine.push(records[0]);
			handleLine(pendingLine.join(""));
			pendingLine.length = 0;
			for (let i = 1; i < records.length - 1; i++) handleLine(records[i]);
			if (records.at(-1)) pendingLine.push(records.at(-1)!);
		},
		discardPending() { pendingLine.length = 0; },
		finish({ code, stderr, spawnError, stopOutcome }: ChildExit): ChildResult {
			const usage = usageTracker.total();
			const result = (outcome: Outcome, observedOutput?: string): ChildResult =>
				({ outcome: usage ? { ...outcome, usage } : outcome, observedOutput });
			const observedOutput = () => streamed.text() || lastNonemptyAnswer;
			if (stopOutcome) return result(stopOutcome, observedOutput());
			const output = lastAssistant?.text || undefined;
			const complete = settled && code === 0 && lastAssistant?.stopReason === "stop" && output;
			if (complete) return result({ status: "completed", output });
			const reason = spawnError || lastAssistant?.errorMessage || stderr.trim() ||
				(lastAssistant?.stopReason ? `Child Pi stopped with ${lastAssistant.stopReason}.` : `Child Pi exited without a completed answer (${code ?? "signal"}).`);
			return result({ status: "failed", output, reason: reason.slice(0, CHILD_ERROR_LIMIT) }, observedOutput());
		},
	};
}
