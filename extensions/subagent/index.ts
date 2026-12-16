import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { runPi, type Outcome } from "./runner.ts";
import { createCandidate, createWorktree, type Candidate, type Worktree } from "./worktree.ts";
import { ConfigError, loadSubagentConfig, resolveChoice, splitModelRef, type SubagentConfig } from "./config.ts";

const ROLES = {
	scout: "Read the workspace, locate relevant code, and report concise findings with file references.",
	planner: "Inspect the workspace and produce a concrete implementation plan. Do not change files.",
	reviewer: "Review the requested code. Report findings with file references and distinguish facts from risks.",
	researcher: "Inspect local material and summarize the evidence and limitations.",
	implementer: "Make the requested changes in your assigned worktree. Report the changes and tests you could not run. The parent will create the candidate commit; you cannot apply it to another worktree.",
} as const;

type Role = keyof typeof ROLES;
const Parameters = Type.Object({
	role: Type.Optional(StringEnum(Object.keys(ROLES) as Role[], { description: "Role, defaults to scout." })),
	task: Type.String({ minLength: 1, maxLength: 16_000, description: "Task to execute." }),
}, { additionalProperties: false });

type Result = Outcome & { role: string; model?: string; worktree?: string; candidate?: Candidate };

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

function result(role: string, outcome: Outcome, worktree?: Worktree, candidate?: Candidate, model?: string) {
	const details: Result = { role, ...outcome, ...(model ? { model } : {}), ...(worktree ? { worktree: worktree.path } : {}), ...(candidate ? { candidate } : {}) };
	const text = [outcome.status, candidate && `Candidate ${candidate.commit} (base ${candidate.base})`,
		worktree && `Worktree: ${worktree.path}`, outcome.reason, outcome.output].filter(Boolean).join(" — ");
	return { content: [{ type: "text" as const, text: toPlainLine(text) }], details };
}

export default function subagent(pi: ExtensionAPI) {
	const active = new Set<AbortController>();
	pi.on("session_shutdown", () => {
		for (const controller of active) controller.abort();
	});
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as Result | undefined;
		if (details && details.status !== "completed") return { isError: true };
	});

	pi.registerTool<typeof Parameters, Result>({
		name: "subagent",
		label: "Subagent",
		description: "Run a foreground Pi subagent in an independent context. Give it a role and a self-contained task. The implementer edits a separate worktree and returns a candidate commit, never applying it to your branch.",
		parameters: Parameters,
		async execute(_id, { role = "scout", task }, signal, _onUpdate, ctx) {
			if (typeof role !== "string" || !Object.hasOwn(ROLES, role)) {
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
			if (signal?.aborted) return result(role, { status: "cancelled", reason: "Cancelled before starting Pi.", }, undefined, undefined, resolvedModel);
			const controller = new AbortController();
			let timedOut = false;
			const timeout = setTimeout(() => { timedOut = true; controller.abort(new Error("Subagent task timed out.")); }, timeoutMs());
			const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
			active.add(controller);
			let worktree: Worktree | undefined;
			let outcome: Outcome | undefined;
			try {
				const auth = await waitForAbort(ctx.modelRegistry.getApiKeyAndHeaders(model), combined);
				if (combined.aborted) return result(role, { status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled before starting Pi." }, undefined, undefined, resolvedModel);
				if (!auth.ok) {
					const prefix = choice.modelRef ? `${configPath()}: roles.${role}.model ${JSON.stringify(choice.modelRef)}: ` : "";
					return result(role, { status: "failed", reason: `${prefix}${auth.error}` }, undefined, undefined, resolvedModel);
				}
				const agentDir = getAgentDir();
				if (role === "implementer") worktree = await createWorktree(ctx.cwd, agentDir, combined);
				outcome = await runPi({
					cwd: worktree?.path ?? ctx.cwd, toolBinDir: join(agentDir, "bin"), model, auth, thinkingLevel: choice.thinkingLevel,
					instruction: ROLES[role as Role], task, writable: !!worktree, signal: combined,
				});
				if (combined.aborted) {
					return result(role, { status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled before creating a candidate commit." }, worktree);
				}
				const candidate = worktree && outcome.status === "completed" ? await createCandidate(worktree, combined) : undefined;
				if (combined.aborted) {
					return result(role, { status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled while creating a candidate commit." }, worktree, candidate);
				}
				if (worktree && outcome.status === "completed" && !candidate) outcome.reason = "No committable changes in the candidate worktree.";
				return result(role, outcome, worktree, candidate, resolvedModel);
			} catch (error) {
				if (combined.aborted) return result(role, { status: timedOut ? "timed-out" : "cancelled", reason: timedOut ? "Subagent task timed out." : "Cancelled by the parent Pi session." }, worktree, undefined, resolvedModel);
				return result(role, { status: "failed", output: outcome?.output, reason: error instanceof Error ? error.message : String(error) }, worktree, undefined, resolvedModel);
			} finally {
				clearTimeout(timeout);
				active.delete(controller);
			}
		},
		renderResult(result, { expanded }, theme) {
			const card = result.details;
			if (!card?.status) return new Text(toDisplayText(result.content.find((c) => c.type === "text")?.text ?? ""), 0, 0);
			const status = theme.fg(card.status === "completed" ? "success" : "error", card.status);
			const text = expanded ? [card.reason, card.output].filter(Boolean).join("\n") : (card.reason ?? card.output ?? "");
			const body = expanded ? toDisplayText(text) : toPlainLine(text).slice(0, 240);
			const candidate = card.candidate ? `\nCandidate: ${toPlainLine(card.candidate.commit)}` : "";
			const worktree = card.worktree ? `\nWorktree: ${toPlainLine(card.worktree)}` : "";
			const model = expanded && card.model ? `\nModel: ${toPlainLine(card.model)}` : "";
			return new Text(`${status} ${card.role}${candidate}${worktree}${model}${body ? `\n${body}` : ""}`, 0, 0);
		},
	});
}
