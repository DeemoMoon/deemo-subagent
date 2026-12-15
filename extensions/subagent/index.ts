/**
 * Pi-native subagent extension.
 *
 * Ticket 01 exposes the minimal read-only Delegated Task path through the
 * public `subagent` Pi tool: on-demand local Supervisor over OS-local IPC,
 * real Pi RPC Executor, persistent Pi session, explicit read-only capability
 * bundle, and a concise Result Card.
 */

import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { callSupervisor } from "./client.ts";

export { createLineAssembler } from "./line.ts";

export interface ResultCard {
	taskId: string;
	runId: string;
	status: string;
	role: string;
	model?: { provider: string; id: string };
	workspace: {
		strategy: string;
		cwd: string;
		sessionFile?: string;
	};
	result: {
		output: string;
		references: string[];
	};
	validation: {
		validator: string;
		passed: boolean;
		evidence: string[];
	};
	limitations: string[];
	nextActions: string[];
	reason?: string;
	createdAt: string;
	updatedAt: string;
}

const SubagentParams = Type.Object({
	action: StringEnum(["run"] as const, {
		description: 'Subagent action. Ticket 01 supports the read-only "run" action.',
	}),
	role: Type.Optional(
		Type.String({ description: 'Read-only Role Profile name. Default: "scout".' }),
	),
	task: Type.String({ description: "Task input for the Delegated Task." }),
});

function failedCard(reason: string, role: string, task: string): ResultCard {
	const timestamp = new Date().toISOString();
	return {
		taskId: "unassigned",
		runId: "unassigned",
		status: "failed",
		role,
		workspace: { strategy: "read-only", cwd: "" },
		result: { output: "", references: [] },
		validation: { validator: "minimal-read-only-v1", passed: false, evidence: [reason] },
		limitations: [task ? "Task did not complete" : "Task input was empty"],
		nextActions: ["Inspect the failure reason and retry with a new Task Run"],
		reason,
		createdAt: timestamp,
		updatedAt: timestamp,
	};
}

export default function (pi: ExtensionAPI) {
	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent") return;
		const details = event.details as { status?: string } | undefined;
		if (!details?.status) return;
		if (details.status !== "completed" && details.status !== "complete-with-limitations") {
			return { isError: true };
		}
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate a bounded Task Run to an independent Pi-native subagent.",
			'Use action "run" to execute a read-only Role Profile through the local Subagent Supervisor',
			"and receive a concise Result Card (status, role, workspace/session reference, validation evidence, limitations, next actions).",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const role = params.role ?? "scout";
			const task = params.task ?? "";

			try {
				const model =
					ctx.model && typeof ctx.model.provider === "string" && typeof ctx.model.id === "string"
						? { provider: ctx.model.provider, id: ctx.model.id }
						: undefined;
				const card = (await callSupervisor(getAgentDir(), "run", {
					role,
					task,
					cwd: ctx.cwd,
					model,
					thinkingLevel: ctx.thinkingLevel,
				})) as ResultCard;

				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const card = failedCard(reason, role, task);
				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			}
		},

		renderCall(args, theme, _context) {
			const role = args.role || "scout";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", role);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const card = result.details as ResultCard | undefined;
			if (!card) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const statusColor =
				card.status === "completed" || card.status === "complete-with-limitations"
					? "success"
					: card.status === "blocked" || card.status === "awaiting-approval"
						? "warning"
						: "error";
			let text =
				theme.fg(statusColor, card.status) +
				" " +
				theme.fg("toolTitle", theme.bold(card.role)) +
				theme.fg("muted", ` ${card.taskId} / ${card.runId}`);
			if (card.reason) text += `\n${theme.fg("error", card.reason)}`;
			if (expanded) {
				if (card.result.output) text += `\n${theme.fg("toolOutput", card.result.output)}`;
				if (card.validation.evidence.length > 0) {
					text += `\n${theme.fg("muted", "Validation evidence:")}`;
					for (const item of card.validation.evidence) text += `\n  ${theme.fg("dim", `- ${item}`)}`;
				}
				if (card.limitations.length > 0) {
					text += `\n${theme.fg("warning", `Limitations: ${card.limitations.join("; ")}`)}`;
				}
				if (card.workspace.sessionFile) {
					text += `\n${theme.fg("dim", `Session: ${card.workspace.sessionFile}`)}`;
				}
			} else if (card.result.output) {
				const preview = card.result.output.length > 120
					? `${card.result.output.slice(0, 120)}...`
					: card.result.output;
				text += `\n${theme.fg("toolOutput", preview)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}
