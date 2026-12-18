import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { clampThinkingLevel, StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { runPi, type ChildActivity, type Outcome, type UsageSummary } from "./runner.ts";
import { createCandidate, createWorktree, type Candidate, type Worktree } from "./worktree.ts";
import { checkInteractive, editSettings, errorText, promptTask, showManualRun } from "./commands.ts";
import { MAX_TASK_LENGTH, taskValidationError } from "./task.ts";
import { taskTimeoutPolicy, watchTaskTime, type ActivePhase, type TaskTimeout, type TaskTiming } from "./timeouts.ts";
import { ConfigError, SETUP_REQUIRED, THINKING_LEVELS, isThinkingLevel, loadSubagentConfig, parseModelRef, readConfigSnapshot, resolveChoice, type SubagentConfig } from "./config.ts";

const ROLES = {
	scout: "Locate relevant code and report concise findings with file references.",
	planner: "Produce a concrete, ordered implementation plan. Do not change files.",
	reviewer: "Review the requested code. Cite file locations and distinguish confirmed issues from possible risks.",
	researcher: "Inspect local material and summarize the evidence and limitations.",
	implementer: "Make the requested changes only in the assigned worktree. Report what changed and what remains unverified. Leave the candidate commit to the parent.",
} as const;

type Role = keyof typeof ROLES;
const roles = Object.keys(ROLES) as Role[];
const isRole = (role: unknown): role is Role => typeof role === "string" && Object.hasOwn(ROLES, role);
const Parameters = Type.Object({
	role: Type.Optional(StringEnum(roles, {
		description: "Role (default: scout): scout locates code; planner plans changes; reviewer reviews code or diffs; researcher synthesizes local sources; implementer edits a separate worktree.",
	})),
	task: Type.String({ minLength: 1, maxLength: MAX_TASK_LENGTH, description: "Self-contained task." }),
	model: Type.Optional(Type.String({ description: "Model override as provider/model-id; otherwise use the role or subagent default." })),
	thinkingLevel: Type.Optional(StringEnum(THINKING_LEVELS, {
		description: "Thinking level override; otherwise use the role or subagent default.",
	})),
}, { additionalProperties: false });

type TaskOutcome = Outcome & { timeout?: TaskTimeout; timing?: TaskTiming; partial?: true };
type Result = TaskOutcome & { role: string; model?: string; thinkingLevel?: string; worktree?: string; candidate?: Candidate };
type Phase = "queued" | ActivePhase;
type Progress = ChildActivity & { role: Role; status: "queued" | "running"; phase: Phase; model: string; thinkingLevel: string; slow?: true };
type Details = Progress | Result;
const isProgress = (details: Details): details is Progress => details.status === "queued" || details.status === "running";

function progressText(progress: Progress): string {
	const { phase, current, recent } = progress;
	if (phase === "queued") return "Queued";
	if (phase === "preparing") return "Preparing child Pi";
	if (phase === "creating-worktree") return "Creating worktree";
	if (phase === "creating-candidate") return "Creating candidate commit";
	const action = (activity: NonNullable<ChildActivity["current"]>) =>
		activity.target ? `${activity.tool} ${activity.target}` : activity.tool;
	if (current) return `Calling ${action(current)}`;
	const last = recent ? ` · Last: ${action(recent)} (${recent.status})` : "";
	return `Waiting for child Pi${last}`;
}

/** 用户模型配置的位置：agent 目录根，不在扩展代码目录里，升级部署不会覆盖它。 */
function configPath(): string {
	return join(getAgentDir(), "subagent.json");
}

function waitForAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Aborted"));
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason ?? new Error("Aborted"));
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}
const toPlainLine = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ");
const toDisplayText = (value: string) => value.split(/\r\n|\r|\n/).map(toPlainLine).join("\n");
function formatUsage(usage?: UsageSummary): string {
	if (!usage) return "";
	const hit = usage.cacheHitRate === undefined ? "n/a" : `${Math.round(usage.cacheHitRate * 100)}%`;
	return `in ${usage.input} · out ${usage.output} · cache ${hit}`;
}

function progressLine(progress: Progress): string {
	const usage = formatUsage(progress.usage);
	return `${progress.role} · ${progressText(progress)}${usage ? ` · ${usage}` : ""}${progress.slow ? " · Still running" : ""}`;
}

type ModelMetadata = { model?: string; thinkingLevel?: string };

function reportOutput({ output, partial }: TaskOutcome) {
	return output && (partial ? `Partial output:\n${output}` : output);
}

function result(role: string, outcome: TaskOutcome, worktree?: Worktree, candidate?: Candidate, modelInfo: ModelMetadata = {}) {
	const details: Result = { role, ...outcome, ...modelInfo, ...(worktree ? { worktree: worktree.path } : {}), ...(candidate ? { candidate } : {}) };
	const text = [outcome.status, candidate && `Candidate ${candidate.commit} (base ${candidate.base})`,
		worktree && `Worktree: ${worktree.path}`, outcome.reason, reportOutput(outcome)].filter(Boolean).join(" — ");
	return { content: [{ type: "text" as const, text: toPlainLine(text) }], details };
}

export default function subagent(pi: ExtensionAPI) {
	const active = new Set<AbortController>();
	let outstanding = 0;
	let running = 0;
	const queue: Array<() => void> = [];
	const releaseSlot = () => {
		running--;
		const next = queue.shift();
		if (next) {
			running++;
			next();
		}
	};
	const waitForSlot = (signal: AbortSignal) => new Promise<boolean>((resolve) => {
		const waiter = () => {
			signal.removeEventListener("abort", abort);
			resolve(true);
		};
		const abort = () => {
			const index = queue.indexOf(waiter);
			if (index >= 0) queue.splice(index, 1);
			signal.removeEventListener("abort", abort);
			resolve(false);
		};
		queue.push(waiter);
		if (signal.aborted) {
			abort();
			return;
		}
		signal.addEventListener("abort", abort, { once: true });
	});
	pi.on("session_shutdown", () => {
		for (const controller of active) controller.abort();
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as Result | undefined;
		if (details && details.status !== "completed") return { isError: true };
	});

	async function executeTask(
		{ role = "scout", task, model: modelOverride, thinkingLevel }: { role?: unknown; task: string; model?: string; thinkingLevel?: unknown },
		ctx: ExtensionContext,
		{ signal, onUpdate, expectedConfigText }: {
			signal?: AbortSignal; onUpdate?: (progress: Progress) => void; expectedConfigText?: string;
		},
	) {
		if (!isRole(role)) {
			return result("unknown", { status: "failed", reason: "Unknown subagent role." });
		}
		const taskError = taskValidationError(task);
		if (taskError) return result(role, { status: "failed", reason: taskError });
		const modelRef = parseModelRef(modelOverride);
		if (modelOverride !== undefined && modelRef === undefined) {
			return result(role, { status: "failed", reason: 'model: expected "provider/model-id".' });
		}
		if (thinkingLevel !== undefined && !isThinkingLevel(thinkingLevel)) {
			return result(role, { status: "failed", reason: `thinkingLevel: expected one of ${THINKING_LEVELS.join(", ")}.` });
		}
		let config: SubagentConfig;
		try {
			const snapshot = readConfigSnapshot(configPath(), roles);
			if (expectedConfigText !== undefined && snapshot.text !== expectedConfigText) {
				return result(role, { status: "failed", reason: "Subagent settings changed. Reopen /subagent to confirm the task with the new settings." });
			}
			config = snapshot.config;
		} catch (error) {
			if (error instanceof ConfigError) return result(role, { status: "failed", reason: error.message });
			throw error;
		}
		if (!config.defaults) return result(role, { status: "failed", reason: SETUP_REQUIRED });
		const selection = config.roles[role];
		const choice = resolveChoice({ model: modelRef, thinkingLevel }, selection, config.defaults);
		const field = modelRef ? "Call parameter model" : `${configPath()}: ${selection?.model ? `roles.${role}` : "defaults"}.model`;
		const { ref, provider, modelId } = choice.modelRef;
		const modelSource = `${field} ${JSON.stringify(ref)}`;
		const model = ctx.modelRegistry.find(provider, modelId);
		if (!model) return result(role, { status: "failed", reason: `${modelSource} is not an available model.` });
		const resolvedModel = `${model.provider}/${model.id}`;
		const resolvedThinking = clampThinkingLevel(model, choice.thinkingLevel);
		const finish = (outcome: TaskOutcome, worktree?: Worktree, candidate?: Candidate) =>
			result(role, outcome, worktree, candidate, { model: resolvedModel, thinkingLevel: resolvedThinking });
		if (signal?.aborted) return finish({ status: "cancelled", reason: "Cancelled before starting Pi." });
		if (outstanding >= config.limits.maxTasks) {
			return finish({ status: "failed", reason: `Too many unfinished subagent tasks (limit ${config.limits.maxTasks}); wait for one to finish.` });
		}
		outstanding++;
		const controller = new AbortController();
		const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
		active.add(controller);
		let timeout: TaskTimeout | undefined;
		let watch: ReturnType<typeof watchTaskTime> | undefined;
		let slotHeld = false;
		let worktree: Worktree | undefined;
		let outcome: Outcome | undefined;
		let observedOutput: string | undefined;
		let latestProgress: Progress | undefined;
		const publish = (phase: Phase, activity?: ChildActivity) => {
			if (!onUpdate || combined.aborted) return;
			latestProgress = { role, status: phase === "queued" ? "queued" : "running", phase, model: resolvedModel,
				thinkingLevel: resolvedThinking, ...(latestProgress?.slow ? { slow: true as const } : {}), ...activity };
			onUpdate(latestProgress);
		};
		const stopClock = () => watch?.finish();
		const stopped = () => {
			const timing = stopClock();
			const usage = outcome?.usage;
			if (!timeout) return finish({ status: "cancelled", reason: "Cancelled by the parent Pi session.", timing, usage }, worktree);
			const cause = timeout.kind === "idle" ? "no progress" : "run limit reached";
			const output = observedOutput ?? outcome?.output;
			return finish({ status: "timed-out", reason: `Subagent task timed out (${cause}; ${timeout.phase}).`, timeout, timing, usage,
				...(output ? { output, partial: true } : {}) }, worktree);
		};
		const checkpoint = () => {
			watch?.check();
			combined.throwIfAborted();
		};
		const enter = (phase: ActivePhase) => {
			watch?.enter(phase);
			combined.throwIfAborted();
			publish(phase);
			checkpoint();
		};
		try {
			if (running < config.limits.maxConcurrency) {
				running++;
				slotHeld = true;
			} else {
				publish("queued");
				slotHeld = await waitForSlot(combined);
				if (!slotHeld) return finish({ status: "cancelled", reason: "Cancelled while waiting for a concurrency slot." });
			}
			if (combined.aborted) return finish({ status: "cancelled", reason: "Cancelled before starting Pi." });
			watch = watchTaskTime(taskTimeoutPolicy(config.timeouts), {
				onWarning() {
					if (!latestProgress || combined.aborted) return;
					latestProgress = { ...latestProgress, slow: true };
					onUpdate?.(latestProgress);
				},
				onTimeout(value) {
					timeout = value;
					controller.abort();
				},
			});
			combined.addEventListener("abort", stopClock, { once: true });
			enter("preparing");
			const auth = await waitForAbort(ctx.modelRegistry.getApiKeyAndHeaders(model), combined);
			checkpoint();
			if (!auth.ok) {
				return finish({ status: "failed", reason: `${modelSource}: ${auth.error}`, timing: watch.finish() });
			}
			const agentDir = getAgentDir();
			if (role === "implementer") {
				enter("creating-worktree");
				worktree = await createWorktree(ctx.cwd, agentDir, combined);
			}
			enter("child");
			const child = await runPi({
				cwd: worktree?.path ?? ctx.cwd, toolBinDir: join(agentDir, "bin"), model, auth, thinkingLevel: resolvedThinking,
				instruction: ROLES[role], task, writable: !!worktree, signal: combined,
				onActivity: onUpdate ? (activity) => publish("child", activity) : undefined,
				onProgress: watch.childProgress,
			});
			outcome = child.outcome;
			observedOutput = child.observedOutput;
			checkpoint();
			let candidate: Candidate | undefined;
			if (worktree && outcome.status === "completed") {
				enter("creating-candidate");
				candidate = await createCandidate(worktree, { signal: combined, beforeCommit: checkpoint });
				checkpoint();
				if (!candidate) outcome.reason = "No committable changes in the candidate worktree.";
			}
			return finish({ ...outcome, timing: watch.finish() }, worktree, candidate);
		} catch (error) {
			watch?.check();
			if (combined.aborted) return stopped();
			return finish({ usage: outcome?.usage, status: "failed", output: outcome?.output,
				reason: error instanceof Error ? error.message : String(error), timing: stopClock() }, worktree);
		} finally {
			combined.removeEventListener("abort", stopClock);
			stopClock();
			active.delete(controller);
			if (slotHeld) releaseSlot();
			outstanding--;
			if (outcome?.usage) {
				const { cacheHitRate: _cacheHitRate, ...usage } = outcome.usage;
				pi.appendUsage({ kind: "subagent", provider: model.provider, model: model.id, usage, note: role });
			}
		}
	}

	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui") return;
		try {
			if (!loadSubagentConfig(configPath(), roles).defaults) ctx.ui.notify(SETUP_REQUIRED, "warning");
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
		}
	});
	pi.registerCommand("subagent-set", {
		description: "Set the default model and thinking level for subagents.",
		handler: (_args, ctx) => editSettings(ctx, configPath(), roles),
	});
	pi.registerCommand("subagent", {
		description: "Run a subagent manually with a role and task.",
		async handler(args, ctx) {
			if (!checkInteractive(ctx, "/subagent")) return;
			try {
				const { config, text } = readConfigSnapshot(configPath(), roles);
				if (!config.defaults) {
					ctx.ui.notify(SETUP_REQUIRED, "warning");
					return;
				}
				const request = await promptTask(ctx, { ...config, defaults: config.defaults }, roles, args);
				if (!request || !checkInteractive(ctx, "/subagent")) return;
				const { details } = await showManualRun(ctx, (signal, update) =>
					executeTask(request, ctx, { signal, expectedConfigText: text, onUpdate: update }));
				pi.sendMessage({
					customType: "subagent-result", display: true, details,
					content: toDisplayText([
						`Subagent ${details.role}: ${details.status}`,
						details.model && `Model: ${details.model} · Thinking: ${details.thinkingLevel}`,
						details.candidate && `Candidate: ${details.candidate.commit} (base ${details.candidate.base})`,
						details.worktree && `Worktree: ${details.worktree}`,
						details.reason, reportOutput(details),
					].filter(Boolean).join("\n")),
				}, { triggerTurn: false });
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});

	pi.registerTool<typeof Parameters, Details>({
		name: "subagent",
		label: "Subagent",
		description: "Delegate to a foreground Pi with its own context. Use multiple subagent calls in one turn for independent tasks; keep dependent steps sequential. The implementer returns a candidate commit without applying it.",
		parameters: Parameters,
		prepareArguments(args) {
			const input = args as Static<typeof Parameters>;
			// Pi drops optional nulls before validation; an explicit override must be a string.
			for (const field of ["model", "thinkingLevel"] as const) {
				if (input?.[field] !== undefined && typeof input[field] !== "string") {
					throw new Error(`${field}: expected a string.`);
				}
			}
			return input;
		},
		execute(_id, args, signal, onUpdate, ctx) {
			return executeTask(args, ctx, {
				signal,
				onUpdate: onUpdate && ((details) => onUpdate({
					content: [{ type: "text", text: progressLine(details) }], details,
				})),
			});
		},
		renderResult(result, { expanded }, theme) {
			const card = result.details;
			if (!card?.status) return new Text(toDisplayText(result.content.find((c) => c.type === "text")?.text ?? ""), 0, 0);
			if (isProgress(card)) return new Text(theme.fg("muted", progressLine(card)), 0, 0);
			const final = card as Result;
			const status = theme.fg(final.status === "completed" ? "success" : "error", final.status);
			const text = expanded ? [final.reason, reportOutput(final)].filter(Boolean).join("\n") : (final.reason ?? reportOutput(final) ?? "");
			const body = expanded ? toDisplayText(text) : toPlainLine(text).slice(0, 240);
			const candidate = final.candidate ? `\nCandidate: ${toPlainLine(final.candidate.commit)}` : "";
			const worktree = final.worktree ? `\nWorktree: ${toPlainLine(final.worktree)}` : "";
			const model = expanded && final.model ? `\nModel: ${toPlainLine(final.model)}` : "";
			const thinking = expanded && final.thinkingLevel ? `\nThinking: ${toPlainLine(final.thinkingLevel)}` : "";
			const usage = formatUsage(final.usage);
			return new Text(`${status} ${final.role}${candidate}${worktree}${model}${thinking}${usage ? `\nUsage: ${usage}` : ""}${body ? `\n${body}` : ""}`, 0, 0);
		},
	});
}
