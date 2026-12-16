import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { clampThinkingLevel, StringEnum, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runPi, type ChildActivity, type Outcome, type UsageSummary } from "./runner.ts";
import { createCandidate, createWorktree, type Candidate, type Worktree } from "./worktree.ts";
import { ConfigError, loadSubagentConfig, resolveChoice, splitModelRef, type SubagentConfig } from "./config.ts";

const ROLES = {
	scout: "Locate relevant code and report concise findings with file references.",
	planner: "Produce a concrete, ordered implementation plan. Do not change files.",
	reviewer: "Review the requested code. Cite file locations and distinguish confirmed issues from possible risks.",
	researcher: "Inspect local material and summarize the evidence and limitations.",
	implementer: "Make the requested changes only in the assigned worktree. Report what changed and what remains unverified. Leave the candidate commit to the parent.",
} as const;

type Role = keyof typeof ROLES;
const isRole = (role: unknown): role is Role => typeof role === "string" && Object.hasOwn(ROLES, role);
const Parameters = Type.Object({
	role: Type.Optional(StringEnum(Object.keys(ROLES) as Role[], {
		description: "Role (default: scout): scout locates code; planner plans changes; reviewer reviews code or diffs; researcher synthesizes local sources; implementer edits a separate worktree.",
	})),
	task: Type.String({ minLength: 1, maxLength: 16_000, description: "Self-contained task." }),
}, { additionalProperties: false });

type Result = Outcome & { role: string; model?: string; thinkingLevel?: string; worktree?: string; candidate?: Candidate };
type Phase = "queued" | "preparing" | "creating-worktree" | "child" | "creating-candidate";
type Progress = ChildActivity & { role: Role; status: "queued" | "running"; phase: Phase; model: string; thinkingLevel: string };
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
const DEFAULT_TIMEOUT_MS = 90_000;

function timeoutMs(): number {
	const configured = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	return Number.isSafeInteger(configured) && configured > 0 && configured <= 2_147_483_647 ? configured : DEFAULT_TIMEOUT_MS;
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

type ModelMetadata = { model?: string; thinkingLevel?: string };

function result(role: string, outcome: Outcome, worktree?: Worktree, candidate?: Candidate, modelInfo: ModelMetadata = {}) {
	const details: Result = { role, ...outcome, ...modelInfo, ...(worktree ? { worktree: worktree.path } : {}), ...(candidate ? { candidate } : {}) };
	const text = [outcome.status, candidate && `Candidate ${candidate.commit} (base ${candidate.base})`,
		worktree && `Worktree: ${worktree.path}`, outcome.reason, outcome.output].filter(Boolean).join(" — ");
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

	pi.registerTool<typeof Parameters, Details>({
		name: "subagent",
		label: "Subagent",
		description: "Delegate to a foreground Pi with its own context. Use multiple subagent calls in one turn for independent tasks; keep dependent steps sequential. The implementer returns a candidate commit without applying it.",
		parameters: Parameters,
		async execute(_id, { role = "scout", task }, signal, onUpdate, ctx) {
			if (!isRole(role)) {
				return result("unknown", { status: "failed", reason: "Unknown subagent role." });
			}
			if (!task?.trim() || task.length > 16_000 || task.includes("\0")) {
				return result(role, { status: "failed", reason: "Provide a nonempty task of at most 16000 characters without NUL bytes." });
			}
			let config: SubagentConfig;
			try {
				config = loadSubagentConfig(configPath(), Object.keys(ROLES));
			} catch (error) {
				if (error instanceof ConfigError) return result(role, { status: "failed", reason: error.message });
				throw error;
			}
			const choice = resolveChoice(config.roles[role], ctx.thinkingLevel);
			let model = ctx.model;
			if (choice.modelRef) {
				const { provider, modelId } = splitModelRef(choice.modelRef);
				model = ctx.modelRegistry.find(provider, modelId);
				if (!model) {
					return result(role, { status: "failed", reason: `${configPath()}: roles.${role}.model ${JSON.stringify(choice.modelRef)} is not an available model.` });
				}
			}
			if (!model) return result(role, { status: "failed", reason: "Select a model in the parent Pi, or configure one in subagent.json." });
			const resolvedModel = `${model.provider}/${model.id}`;
			const provider = model.provider;
			const modelId = model.id;
			const resolvedThinking = clampThinkingLevel(model, (choice.thinkingLevel ?? "medium") as ModelThinkingLevel);
			const finish = (outcome: Outcome, worktree?: Worktree, candidate?: Candidate) =>
				result(role, outcome, worktree, candidate, { model: resolvedModel, thinkingLevel: resolvedThinking });
			if (signal?.aborted) return finish({ status: "cancelled", reason: "Cancelled before starting Pi." });
			if (outstanding >= config.limits.maxTasks) {
				return finish({ status: "failed", reason: `Too many unfinished subagent tasks (limit ${config.limits.maxTasks}); wait for one to finish.` });
			}
			outstanding++;
			const controller = new AbortController();
			const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
			active.add(controller);
			let timedOut = false;
			let timeout: ReturnType<typeof setTimeout> | undefined;
			let slotHeld = false;
			let worktree: Worktree | undefined;
			let outcome: Outcome | undefined;
			const publish = (phase: Phase, activity?: ChildActivity) => {
				if (!onUpdate || combined.aborted) return;
				const details: Progress = { role, status: phase === "queued" ? "queued" : "running", phase, model: resolvedModel, thinkingLevel: resolvedThinking, ...activity };
				const usage = formatUsage(details.usage);
				onUpdate({ content: [{ type: "text", text: `${role} · ${progressText(details)}${usage ? ` · ${usage}` : ""}` }], details });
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
				timeout = setTimeout(() => { timedOut = true; controller.abort(new Error("Subagent task timed out.")); }, timeoutMs());
				publish("preparing");
				const auth = await waitForAbort(ctx.modelRegistry.getApiKeyAndHeaders(model), combined);
				if (combined.aborted) return finish({ status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled before starting Pi." });
				if (!auth.ok) {
					const prefix = choice.modelRef ? `${configPath()}: roles.${role}.model ${JSON.stringify(choice.modelRef)}: ` : "";
					return finish({ status: "failed", reason: `${prefix}${auth.error}` });
				}
				const agentDir = getAgentDir();
				if (role === "implementer") {
					publish("creating-worktree");
					worktree = await createWorktree(ctx.cwd, agentDir, combined);
				}
				publish("child");
				outcome = await runPi({
					cwd: worktree?.path ?? ctx.cwd, toolBinDir: join(agentDir, "bin"), model, auth, thinkingLevel: resolvedThinking,
					instruction: ROLES[role], task, writable: !!worktree, signal: combined,
					onActivity: onUpdate ? (activity) => publish("child", activity) : undefined,
				});
				if (combined.aborted) {
					return finish({ ...(outcome?.usage ? { usage: outcome.usage } : {}), status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled before creating a candidate commit." }, worktree);
				}
				let candidate: Candidate | undefined;
				if (worktree && outcome.status === "completed") {
					publish("creating-candidate");
					candidate = await createCandidate(worktree, combined);
				}
				if (combined.aborted) {
					return finish({ ...(outcome?.usage ? { usage: outcome.usage } : {}), status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled while creating a candidate commit." }, worktree, candidate);
				}
				if (worktree && outcome.status === "completed" && !candidate) outcome.reason = "No committable changes in the candidate worktree.";
				return finish(outcome, worktree, candidate);
			} catch (error) {
				if (combined.aborted) return finish({ ...(outcome?.usage ? { usage: outcome.usage } : {}), status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled by the parent Pi session." }, worktree);
				return finish({ ...(outcome?.usage ? { usage: outcome.usage } : {}), status: "failed", output: outcome?.output, reason: error instanceof Error ? error.message : String(error) }, worktree);
			} finally {
				if (timeout) clearTimeout(timeout);
				active.delete(controller);
				if (slotHeld) releaseSlot();
				outstanding--;
				if (outcome?.usage) {
					const { cacheHitRate: _cacheHitRate, ...usage } = outcome.usage;
					pi.appendUsage({ kind: "subagent", provider, model: modelId, usage, note: role });
				}
			}
		},
		renderResult(result, { expanded }, theme) {
			const card = result.details;
			if (!card?.status) return new Text(toDisplayText(result.content.find((c) => c.type === "text")?.text ?? ""), 0, 0);
			if (isProgress(card)) {
				const usage = formatUsage(card.usage);
				return new Text(theme.fg("muted", `${card.role} · ${progressText(card)}${usage ? ` · ${usage}` : ""}`), 0, 0);
			}
			const final = card as Result;
			const status = theme.fg(final.status === "completed" ? "success" : "error", final.status);
			const text = expanded ? [final.reason, final.output].filter(Boolean).join("\n") : (final.reason ?? final.output ?? "");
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
