/**
 * Pi-native subagent extension (v1).
 *
 * Delegated Task control plane through the public `subagent` and
 * `subagent_apply` Pi tools: on-demand local Supervisor over OS-local IPC,
 * real Pi RPC Executor, persistent Pi sessions, explicit Capability Bundles /
 * Provider Registry, isolated Run Workspaces, approval-gated delivery,
 * dependencies, scheduling, recovery, retention and cleanup. Task state is
 * Supervisor-owned and scoped by Pi agent directory + workspace identity.
 */

import { randomBytes } from "node:crypto";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { callSupervisor } from "./client.ts";
import { ERROR_STATUSES, isTerminalStatus, statusColorToken } from "./status.mjs";

export { createLineAssembler } from "./line.ts";

export interface WorkspaceView {
	strategy: string;
	cwd: string;
	sessionFile?: string;
	isolation?: string;
	worktree?: string;
	branch?: string;
	repositoryRoot?: string;
	projectCwd?: string;
	sourceCwd?: string;
	stagedArtifactDir?: string;
	target?: string | null;
	targetPath?: string | null;
	baseState?: Record<string, unknown>;
	[key: string]: unknown;
}

export interface ValidationView {
	validator: string;
	passed: boolean;
	evidence: string[];
	[key: string]: unknown;
}

export interface ApprovalView {
	requestId?: string;
	status?: string;
	sideEffect?: string;
	action?: string;
	target?: string;
	summary?: string;
	impact?: string;
	parametersDigest?: string;
	requestedAt?: string;
	requestedBy?: string;
	decidedAt?: string;
	decidedBy?: string;
	consumedAt?: string;
	consumed?: boolean;
	decision?: string;
	reason?: string;
	[key: string]: unknown;
}

export interface ProviderView extends Record<string, unknown> {
	id: string;
	bundle: string;
	descriptor?: Record<string, unknown>;
	probe?: { passed: boolean; checkedAt: string; evidence: string[]; [key: string]: unknown };
	available?: boolean;
	status?: string;
}

export interface ArtifactReference {
	ref: string;
	id?: string;
	type?: string;
	path?: string;
	relativePath?: string;
	digest?: string;
	size?: number;
	[key: string]: unknown;
}

export interface CommitReference {
	ref: string;
	id?: string;
	type?: string;
	sha?: string;
	tree?: string;
	branch?: string;
	[key: string]: unknown;
}

export interface ResultCard {
	taskId: string;
	runId: string;
	status: string;
	role: string;
	model?: { provider: string; id: string };
	provider?: string;
	providerView?: ProviderView;
	providerSelection?: Record<string, unknown>;
	bundle?: string;
	capabilities?: string[];
	candidates?: unknown[];
	requestedProvider?: string;
	sideEffect?: string;
	approval?: ApprovalView;
	cleanup?: Record<string, unknown>;
	integration?: Record<string, unknown>;
	pinned?: boolean;
	summaryOnly?: boolean;
	retention?: Record<string, unknown>;
	workspace: WorkspaceView;
	result: {
		output: string;
		references: string[];
		artifacts?: ArtifactReference[];
		commits?: CommitReference[];
		candidateCommit?: Record<string, unknown>;
		reviewedCommit?: Record<string, unknown>;
		review?: Record<string, unknown>;
		integration?: Record<string, unknown>;
	};
	artifacts?: ArtifactReference[];
	commits?: CommitReference[];
	references?: string[];
	dependencies?: Array<Record<string, unknown>>;
	resultContract?: Record<string, unknown>;
	promotion?: Record<string, unknown>;
	validation: ValidationView;
	limitations: string[];
	nextActions: string[];
	reason?: string;
	sourceSession?: string;
	audit?: Array<{ action: string; sessionId: string; timestamp: string }>;
	timedOut?: boolean;
	createdAt: string;
	updatedAt: string;
	[key: string]: unknown;
}

interface ListResult {
	tasks: ResultCard[];
	count: number;
	scope: { workspaceIdentity: string };
	reason?: string;
}

interface ProvidersResult {
	bundles: unknown[];
	roles: unknown[];
	providers: unknown[];
	count: number;
	config?: Record<string, unknown>;
	projectConfig?: Record<string, unknown>;
	reason?: string;
}

const SubagentParams = Type.Object({
	action: StringEnum(
		[
			"providers",
			"run",
			"review",
			"start",
			"status",
			"await",
			"list",
			"pause",
			"resume",
			"cancel",
			"pin",
			"unpin",
			"summary-only",
		] as const,
		{
			description:
				'Subagent action: "providers" lists Capability Bundles, Role Profiles and Provider Registry with Capability Probe results; "run" creates and waits, "review" explicitly creates an independent reviewer Task Run for a completed implementer candidate commit, "start" creates a background Task Run, "status"/"await" inspect one Task Run, "list" lists Task Runs in the current Task Scope, "pause" suspends a running Task Run after confirming the Pi session is saved, "resume" reopens the same Pi session and Run Workspace for a suspended Task Run, "cancel" terminates the Executor process group into terminal cancelled, "pin"/"unpin" protect a Task Run from automatic retention cleanup, and "summary-only" retains only status and final summary while removing detailed logs, session, Run Workspace and detailed input.',
		},
	),
	role: Type.Optional(
		Type.String({ description: 'Role Profile name (scout, planner, reviewer, implementer, researcher, author, analyst). Default: "scout".' }),
	),
	task: Type.Optional(Type.String({ description: "Task input for the Delegated Task (run/start)." })),
	target: Type.Optional(
		Type.String({
			description:
				"Declared destination path for an office author/analyst Staged Artifact; its Base State is recorded before the Task Run begins and Promotion may only deliver to this target.",
		}),
	),
	resultContract: Type.Optional(
		Type.Any({
			description:
				"Optional office Result Contract: target, artifact/artifacts, format/parseable, invariants (critical by default; non-critical limitations), allowed/forbidden/requireNoLimitations, and optional type/kind.",
		}),
	),
	invariants: Type.Optional(
		Type.Array(Type.Any(), {
			description: "Optional declared artifact invariants checked independently by the Result Validator.",
		}),
	),
	model: Type.Optional(
		Type.Union(
			[
				Type.String(),
				Type.Object({ provider: Type.String(), id: Type.String() }),
			],
			{
				description:
					'Optional narrower model selection ("provider/id" or {provider,id}) within the Role Profile allowlist and parent budget. Default: inherit parent model; unavailable or disallowed models are blocked without silent fallback.',
			},
		),
	),
	depth: Type.Optional(
		Type.Number({
			description:
				"Delegation depth for this Task Run; default 1, explicit Role Profile/config allowance at most 2. Exceeding the Supervisor limit is blocked before Executor start.",
		}),
	),
	parentTaskId: Type.Optional(
		Type.String({ description: "Optional parent Task ID in the same Task Scope used to enforce delegation depth and parent Role Profile constraints." }),
	),
	parentRunId: Type.Optional(
		Type.String({ description: "Optional parent Run ID in the same Task Scope used to enforce delegation depth and parent Role Profile constraints." }),
	),
	taskId: Type.Optional(Type.String({ description: "Stable Task ID returned by start/run; for review, the implementer candidate Task ID." })),
	runId: Type.Optional(Type.String({ description: "Stable Task Run ID returned by start/run; for review, the implementer candidate Run ID." })),
	commit: Type.Optional(Type.String({ description: "Exact candidate commit identity to review (must match the implementer Run candidate commit)." })),
	reviewScope: Type.Optional(Type.String({ description: "Optional review scope note/paths; exact Base State..commit scope and diff digest are always bound." })),
	provider: Type.Optional(
		Type.String({ description: "Provider ID selected from the Provider Registry (run/start); fixed for the Task Run." }),
	),
	capability: Type.Optional(
		Type.String({ description: "Single Capability Requirement for run/start (tool-independent; excludes concrete tool names)." }),
	),
	capabilities: Type.Optional(
		Type.Array(Type.String(), { description: "Capability Requirements for run/start." }),
	),
	bundle: Type.Optional(
		Type.String({ description: "Capability Bundle option within the Role Profile's allowed bundles." }),
	),
	dependsOn: Type.Optional(
		Type.Array(Type.Any(), {
			description:
				"Structured dependencies on upstream Task IDs (strings or objects with taskId/runId and explicit artifact/commit references). Downstream starts only after every upstream succeeds and validates; upstream stdout, logs and hidden history are never forwarded.",
		}),
	),
	references: Type.Optional(
		Type.Array(Type.Any(), {
			description:
				"Explicit upstream artifact/commit handles (or reference objects) consumed by this Task Run; required when an upstream dependency produced artifact/commit references.",
		}),
	),
	timeoutMs: Type.Optional(
		Type.Number({
			description:
				"For await: timeout returns current state without cancelling. For run/start: Task Run execution timeout in milliseconds (timed-out is terminal and not retried).",
		}),
	),
	pin: Type.Optional(
		Type.Boolean({
			description:
				"Pin the Task Run so automatic retention cleanup never removes its detailed logs, session or Run Workspace (run/start pin on create, pin action toggles).",
		}),
	),
	summaryOnly: Type.Optional(
		Type.Boolean({
			description:
				"Retain only Task status and final summary for this Task Run; detailed logs, session, Run Workspace and detailed inputs are removed and skip retention waiting.",
		}),
	),
	retentionDays: Type.Optional(
		Type.Number({ description: "Optional per-task detailed-log retention override in days (default 14 days, configurable in Pi agent directory)." }),
	),
	retentionMs: Type.Optional(
		Type.Number({ description: "Optional per-task detailed-log retention override in milliseconds." }),
	),
});

const SubagentApplyParams = Type.Object({
	action: StringEnum(["promote", "integrate", "cleanup"] as const, {
		description:
			'Controlled delivery/apply action: "cleanup" removes Supervisor-owned Task Run logs, session and Run Workspace after Approval Policy confirmation (optionally summary-only); "promote" and "integrate" are controlled-delivery entry points.',
	}),
	taskId: Type.Optional(Type.String({ description: "Stable Task ID returned by subagent start/run." })),
	runId: Type.Optional(Type.String({ description: "Stable Task Run ID returned by subagent start/run." })),
	target: Type.Optional(Type.String({ description: "Declared target for controlled delivery actions." })),
	summaryOnly: Type.Optional(
		Type.Boolean({ description: "With cleanup, retain only status and final summary after removing detailed logs, session, Run Workspace and input details." }),
	),
	mode: Type.Optional(Type.String({ description: 'Optional cleanup mode: "full" (default) or "summary-only".' })),
});

function isTerminal(status: unknown): boolean {
	return isTerminalStatus(status);
}

function getParentSessionId(ctx: any): string {
	try {
		const sessionManager = ctx?.sessionManager;
		const candidates = [
			sessionManager?.getSessionId?.(),
			sessionManager?.getSessionFile?.(),
			sessionManager?.getHeader?.()?.id,
			ctx?.sessionId,
			ctx?.sessionFile,
		];
		for (const candidate of candidates) {
			if (typeof candidate === "string" && candidate.trim()) return candidate;
		}
	} catch {
		/* fall back to unknown */
	}
	return "unknown";
}

function getSessionCwd(ctx: any): string {
	if (typeof ctx?.cwd === "string" && ctx.cwd) return ctx.cwd;
	try {
		const cwd = ctx?.sessionManager?.getCwd?.();
		if (typeof cwd === "string" && cwd) return cwd;
	} catch {
		/* fall through */
	}
	return process.cwd();
}

function failedCard(
	reason: string,
	role: string,
	task: string,
	extra: { taskId?: string; runId?: string; sourceSession?: string; status?: string } = {},
): ResultCard {
	const timestamp = new Date().toISOString();
	return {
		taskId: extra.taskId ?? "unassigned",
		runId: extra.runId ?? "unassigned",
		status: extra.status ?? "failed",
		role,
		workspace: { strategy: "read-only", cwd: "" },
		result: { output: "", references: [], artifacts: [], commits: [] },
		artifacts: [],
		commits: [],
		references: [],
		validation: { validator: "minimal-read-only-v1", passed: false, evidence: [reason] },
		limitations: [task ? "Task did not complete" : "Task input was empty"],
		nextActions: ["Inspect the failure reason and retry with a new Task Run"],
		reason,
		...(extra.sourceSession ? { sourceSession: extra.sourceSession } : {}),
		createdAt: timestamp,
		updatedAt: timestamp,
	};
}

function notifyCompletionOnce(
	ctx: any,
	card: ResultCard,
	notifiedTasks: Set<string>,
): void {
	if (!isTerminal(card.status)) return;
	if (!ctx?.hasUI) return;
	const notify = ctx?.ui?.notify;
	if (typeof notify !== "function") return;
	const key = card.taskId || card.runId;
	if (key && notifiedTasks.has(key)) return;
	if (key) notifiedTasks.add(key);
	const reason = card.reason ? `: ${card.reason}` : "";
	const message = `Subagent ${card.role || "task"} ${card.taskId}/${card.runId} ${card.status}${reason}`;
	const type =
		card.status === "completed" || card.status === "complete-with-limitations"
			? "info"
			: card.status === "suspended" || card.status === "awaiting-approval"
				? "warning"
				: "error";
	try {
		notify(message, type);
	} catch {
		/* UI may have closed with the parent session */
	}
}

function cardScopeCwd(card: ResultCard | undefined, fallback: string): string {
	const workspace = card?.workspace;
	return workspace?.projectCwd ?? workspace?.sourceCwd ?? workspace?.repositoryRoot ?? workspace?.cwd ?? fallback;
}

function backgroundWaitMs(): number {
	const raw = Number(process.env.PI_SUBAGENT_BACKGROUND_WAIT_MS);
	return Number.isFinite(raw) && raw > 0 ? Math.max(50, Math.floor(raw)) : 110_000;
}

function watchBackgroundTask(
	agentDir: string,
	card: ResultCard,
	ctx: any,
	notifiedTasks: Set<string>,
	watchingTasks: Set<string>,
): void {
	const key = card.taskId || card.runId;
	if (key) {
		if (notifiedTasks.has(key) || watchingTasks.has(key)) return;
		watchingTasks.add(key);
	}
	const cwd = cardScopeCwd(card, ctx?.cwd ?? process.cwd());
	void (async () => {
		try {
			while (true) {
				let result: ResultCard;
				try {
					result = (await callSupervisor(agentDir, "await", {
						taskId: card.taskId,
						runId: card.runId,
						cwd,
						timeoutMs: backgroundWaitMs(),
						internal: true,
					})) as ResultCard;
				} catch {
					// Keep the non-context watcher alive across transient Supervisor/IPC
					// failures; it is removed when the task reaches a terminal status.
					if (!ctx?.hasUI) break;
					await new Promise((resolve) => setTimeout(resolve, Math.min(1000, backgroundWaitMs())));
					continue;
				}
				if (isTerminal(result.status)) {
					notifyCompletionOnce(ctx, result, notifiedTasks);
					break;
				}
				// awaiting-approval and suspended Task Runs do not execute on their
				// own; keeping a watcher alive would pin the Supervisor (or respawn
				// it after an intentional shutdown) without a completion event.
				if (result.status !== "queued" && result.status !== "running") break;
				if (!ctx?.hasUI) break;
			}
		} finally {
			if (key) watchingTasks.delete(key);
		}
	})();
}

function isListResult(value: any): value is ListResult {
	return Boolean(value) && Array.isArray(value.tasks);
}

function isProvidersResult(value: any): value is ProvidersResult {
	return Boolean(value) && Array.isArray(value.providers) && Array.isArray(value.bundles);
}

function approvalPromptFor(card: ResultCard): { title: string; message: string } {
	const approval = (card.approval ?? {}) as Record<string, any>;
	const sideEffect = String(approval.sideEffect ?? card.sideEffect ?? "controlled-delivery");
	const action = String(approval.action ?? "action");
	const title = `Approve ${sideEffect}: ${action}`;
	const lines = [
		`Task Run: ${card.taskId} / ${card.runId}`,
		`Action: ${action}`,
		`Side Effect: ${sideEffect}`,
		`Target: ${approval.target ?? cardScopeCwd(card, "")}`,
		`Summary: ${approval.summary ?? ""}`,
	];
	if (approval.impact) lines.push(`Impact: ${approval.impact}`);
	lines.push("Confirm to execute this single approved action, or reject to keep it awaiting approval.");
	return { title, message: lines.join("\n") };
}

async function resolvePendingApproval(
	agentDir: string,
	card: ResultCard,
	ctx: any,
	sourceSession: string,
	cwd: string,
): Promise<{ card: ResultCard; approved: boolean; prompted: boolean }> {
	const approval = card.approval as Record<string, any> | undefined;
	if (
		card.status !== "awaiting-approval" ||
		!approval ||
		approval.status !== "pending" ||
		typeof approval.requestId !== "string"
	) {
		return { card, approved: false, prompted: false };
	}
	if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
		return { card, approved: false, prompted: false };
	}
	const { title, message } = approvalPromptFor(card);
	let decision = false;
	try {
		decision = (await ctx.ui.confirm(title, message)) === true;
	} catch {
		decision = false;
	}
	const approvalCwd = cardScopeCwd(card, cwd);
	const uiGrant = randomBytes(24).toString("hex");
	await callSupervisor(agentDir, "register-ui-grant", {
		cwd: approvalCwd,
		sourceSession,
		clientPid: process.pid,
		uiGrant,
	});
	const next = (await callSupervisor(agentDir, decision ? "approve" : "reject", {
		cwd: approvalCwd,
		taskId: card.taskId,
		runId: card.runId,
		requestId: approval.requestId,
		sourceSession,
		uiGrant,
	})) as ResultCard;
	return { card: next, approved: decision, prompted: true };
}

async function ensureProjectConfigConfirmation(
	agentDir: string,
	cwd: string,
	ctx: any,
	sourceSession: string,
): Promise<void> {
	try {
		const status = (await callSupervisor(agentDir, "project-config-status", {
			cwd,
			sourceSession,
		})) as {
			pending?: Array<{ path: string; digest: string; kind?: string }>;
			invalid?: Array<{ path: string; digest: string; kind?: string; error?: string }>;
		};
		const invalid = Array.isArray(status?.invalid) ? status.invalid : [];
		if (invalid.length > 0) {
			await callSupervisor(agentDir, "project-config-decision", {
				cwd,
				sourceSession,
				trusted: false,
				files: invalid.map((entry) => ({ path: entry.path, digest: entry.digest })),
			});
		}
		const pending = Array.isArray(status?.pending) ? status.pending : [];
		if (pending.length === 0) return;
		if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") return;
		const message = [
			"Project configuration requires explicit confirmation before it can expand child Role Profile or Capability Bundle capabilities:",
			...pending.map((entry) => `- ${entry.kind ?? "config"}: ${entry.path} (sha256:${entry.digest})`),
			"Confirm to trust this exact content; any later content change requires re-confirmation.",
		].join("\n");
		let trusted = false;
		try {
			trusted = (await ctx.ui.confirm("Trust project configuration?", message)) === true;
		} catch {
			trusted = false;
		}
		await callSupervisor(agentDir, "project-config-decision", {
			cwd,
			sourceSession,
			trusted,
			files: pending.map((entry) => ({ path: entry.path, digest: entry.digest })),
		});
	} catch {
		/* project confirmation is best effort; unconfirmed project config stays ignored */
	}
}

export default function (pi: ExtensionAPI) {
	const notifiedTasks = new Set<string>();
	const watchingTasks = new Set<string>();

	// Tool execute results cannot set runtime error state directly, so patch it through the result hook.
	pi.on("tool_result", (event) => {
		if (event.toolName !== "subagent" && event.toolName !== "subagent_apply") return;
		const details = event.details as { status?: string } | undefined;
		if (!details?.status) return;
		if (!ERROR_STATUSES.has(details.status)) return;
		return { isError: true };
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate bounded Task Runs to an independent Pi-native subagent.",
			'Use action "providers" to inspect explicit Capability Bundles, Role Profiles and the Provider Registry with Capability Probe results,',
			'"run" to create and await a Role Profile with explicit Provider selection preflight, "review" to explicitly create an independent reviewer Task Run for a completed implementer candidate commit (never auto-dispatched, never self-reviewed), "start" to create a background Task Run and return stable Task/Run IDs immediately,',
			'"status" and "await" to inspect a Task Run across parent sessions (await timeout returns current status without cancelling),',
			'"list" to list Task Runs in the current Task Scope,',
			'"pause" to abort the current turn, confirm the Pi session is saved, and suspend the Task Run without occupying an Executor,',
			'"resume" to reopen the same Pi session and Run Workspace for a suspended Task Run, and "cancel" to terminate the Executor process group into terminal cancelled.',
			"Failed, timed-out, blocked, completed, and cancelled Task Runs cannot be resumed or retried automatically; redo with a new Task Run.",
			"Code Task Runs use an isolated Git worktree/branch from their recorded Base State; implementer Runs produce candidate commits only, and only an independent reviewer Task Run can form a Reviewed Commit bound to exact commit identity, review scope and verification evidence.",
			"Office author/analyst Task Runs write only in an isolated staged artifact directory; the Result Validator independently checks artifact existence, digest, parseability and declared invariants, recording limitations or blocking critical failures. Use subagent_apply promote with target Approval and Base State drift checks to deliver a Staged Artifact.",
			"Select Provider via the provider parameter when multiple candidates exist; the selected concrete Pi tools/resources are injected for that Run only.",
			"Tasks are scheduled with configurable defaults (4 running Executors per workspace, 8 per Supervisor, FIFO per workspace and round-robin across workspaces); suspended and awaiting-approval Runs do not occupy slots.",
			"Delegation depth defaults to 1 and is explicitly allowed at most 2; models inherit the parent and may only narrow within Role Profile and parent budget bounds, and the actual Executor model is recorded.",
			"Declare dependsOn to gate a downstream Task Run on successful, validated upstream Task Runs; downstream receives structured Result Cards, validation evidence and explicit artifact/commit references, never upstream stdout, logs or hidden history.",
			"Detailed logs are retained for 14 days by default and automatically cleaned up per Task Scope; pin protects a Task Run from retention cleanup, summary-only retains only status and final summary, and explicit cleanup never deletes promoted or integrated target files.",
			"Side Effects read and isolated-write run without per-file approval; controlled-delivery and external-action remain awaiting-approval until an active Pi UI confirms them.",
			"Results are concise Result Cards (status, role, provider, workspace/session reference, result/artifact/commit references, candidate/Reviewed Commit handles, validation evidence, limitations, next actions).",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action;
			const role = action === "review" ? "reviewer" : (params.role ?? "scout");
			const task = params.task ?? "";
			const sourceSession = getParentSessionId(ctx);
			const cwd = getSessionCwd(ctx);
			const timeoutMs = params.timeoutMs;

			try {
				const parentModel =
					ctx?.model && typeof ctx.model.provider === "string" && typeof ctx.model.id === "string"
						? { provider: ctx.model.provider, id: ctx.model.id }
						: undefined;
				const requestedModel =
					typeof params.model === "string" && params.model.trim()
						? params.model.trim()
						: params.model && typeof params.model === "object"
							? params.model
							: undefined;
				const agentDir = getAgentDir();
				if (["providers", "run", "start", "review"].includes(action)) {
					await ensureProjectConfigConfirmation(agentDir, cwd, ctx, sourceSession);
				}

				if (action === "list") {
					const result = (await callSupervisor(agentDir, "list", {
						cwd,
						sourceSession,
					})) as ListResult;
					return {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
						details: result,
					};
				}

				if (action === "providers") {
					const result = (await callSupervisor(agentDir, "providers", {
						cwd,
						sourceSession,
						...(params.role ? { role: params.role } : {}),
						...(params.bundle ? { bundle: params.bundle } : {}),
						...(params.capability ? { capability: params.capability } : {}),
						...(params.capabilities ? { capabilities: params.capabilities } : {}),
					})) as ProvidersResult;
					return {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
						details: result,
					};
				}

				const payload: Record<string, unknown> = {
					cwd,
					sourceSession,
					role,
					task,
					parentModel,
					model: parentModel,
					thinkingLevel: ctx?.thinkingLevel,
				};
				if (requestedModel !== undefined) payload.requestedModel = requestedModel;
				if (params.taskId) payload.taskId = params.taskId;
				if (params.runId) payload.runId = params.runId;
				if (params.commit) payload.commit = params.commit;
				if (params.reviewScope) payload.reviewScope = params.reviewScope;
				if (timeoutMs !== undefined) payload.timeoutMs = timeoutMs;
				if (params.target) payload.target = params.target;
				if (params.resultContract) payload.resultContract = params.resultContract;
				if (params.invariants) payload.invariants = params.invariants;
				if (params.provider) payload.provider = params.provider;
				if (params.bundle) payload.bundle = params.bundle;
				if (params.capability) payload.capability = params.capability;
				if (params.capabilities) payload.capabilities = params.capabilities;
				const rawDepth = params.depth;
				if (rawDepth !== undefined && rawDepth !== null) payload.delegationDepth = rawDepth;
				if (params.parentTaskId) payload.parentTaskId = params.parentTaskId;
				if (params.parentRunId) payload.parentRunId = params.parentRunId;
				if (
					rawDepth === undefined &&
					!params.parentTaskId &&
					!params.parentRunId &&
					process.env.PI_SUBAGENT_DELEGATION_DEPTH !== undefined
				) {
					const parentDepth = Number(process.env.PI_SUBAGENT_DELEGATION_DEPTH);
					if (Number.isFinite(parentDepth) && parentDepth >= 0) {
						payload.parentDelegationDepth = parentDepth;
					}
				}
				if (params.dependsOn) payload.dependsOn = params.dependsOn;
				if (params.references) payload.references = params.references;
				if (params.pin !== undefined) payload.pin = params.pin;
				if (params.summaryOnly !== undefined) payload.summaryOnly = params.summaryOnly;
				if (params.retentionDays !== undefined) payload.retentionDays = params.retentionDays;
				if (params.retentionMs !== undefined) payload.retentionMs = params.retentionMs;

				let card = (await callSupervisor(agentDir, action, payload)) as ResultCard;
				if (
					card.status === "awaiting-approval" &&
					card.approval?.status === "pending" &&
					(action === "run" || action === "start" || action === "await")
				) {
					const resolved = await resolvePendingApproval(agentDir, card, ctx, sourceSession, cwd);
					card = resolved.card;
					if (resolved.approved && action === "run" && !isTerminal(card.status)) {
						card = (await callSupervisor(agentDir, "await", {
							cwd: cardScopeCwd(card, cwd),
							sourceSession,
							taskId: card.taskId,
							runId: card.runId,
							internal: true,
						})) as ResultCard;
					}
					if (resolved.approved && action === "await" && !isTerminal(card.status)) {
						card = (await callSupervisor(agentDir, "await", {
							cwd: cardScopeCwd(card, cwd),
							sourceSession,
							taskId: card.taskId,
							runId: card.runId,
							...(timeoutMs !== undefined ? { timeoutMs } : {}),
						})) as ResultCard;
					}
				}
				if (
					action === "start" &&
					(card.status === "queued" || card.status === "running") &&
					ctx?.hasUI &&
					typeof ctx?.ui?.notify === "function"
				) {
					watchBackgroundTask(agentDir, card, ctx, notifiedTasks, watchingTasks);
				}
				if (action !== "run" && !isListResult(card)) {
					notifyCompletionOnce(ctx, card, notifiedTasks);
				}
				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const errorCode = (error as { code?: string } | undefined)?.code;
				const mismatchBlocked = errorCode === "protocol_mismatch" || errorCode === "protocol_mismatch_active_tasks";
				if (action === "list") {
					const result = { tasks: [], count: 0, reason };
					return {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
						details: result,
					};
				}
				if (action === "providers") {
					const result = { bundles: [], roles: [], providers: [], count: 0, reason };
					return {
						content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
						details: result,
					};
				}
				const card = failedCard(reason, role, task, {
					taskId: params.taskId,
					runId: params.runId,
					sourceSession,
					...(mismatchBlocked ? { status: "blocked" } : {}),
				});
				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			}
		},

		renderCall(args, theme, _context) {
			const action = args.action || "run";
			const role = args.role || "scout";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "";
			let text = theme.fg("toolTitle", theme.bold("subagent ")) + theme.fg("accent", action);
			if (action === "run" || action === "start") text += theme.fg("muted", ` (${role})`);
			if (args.taskId) text += theme.fg("muted", ` ${args.taskId}`);
			if (preview) text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const details = result.details as any;
			if (isListResult(details)) {
				let text = theme.fg("toolTitle", theme.bold("Task Runs")) + theme.fg("muted", ` ${details.tasks.length}`);
				const limit = expanded ? 50 : 10;
				for (const card of details.tasks.slice(0, limit)) {
					text += `\n  ${theme.fg("accent", card.status)} ${theme.fg("toolTitle", card.role)} ${theme.fg("muted", `${card.taskId} / ${card.runId}`)}`;
				}
				if (details.tasks.length > limit) {
					text += `\n  ${theme.fg("dim", `... ${details.tasks.length - limit} more`)}`;
				}
				return new Text(text, 0, 0);
			}
			if (isProvidersResult(details)) {
				let text =
					theme.fg("toolTitle", theme.bold("Provider Registry")) +
					theme.fg("muted", ` ${details.providers.length} providers / ${details.bundles.length} bundles`);
				for (const provider of details.providers as any[]) {
					const statusColor = provider.available ? "success" : "warning";
					text += `\n  ${theme.fg(statusColor, provider.status ?? (provider.available ? "available" : "unavailable"))} ${theme.fg("toolTitle", provider.id)} ${theme.fg("muted", `(${provider.bundle})`)}`;
				}
				return new Text(text, 0, 0);
			}

			const card = details as ResultCard | undefined;
			if (!card) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const statusColor = statusColorToken(card.status);
			let text =
				theme.fg(statusColor, card.status) +
				" " +
				theme.fg("toolTitle", theme.bold(card.role)) +
				theme.fg("muted", ` ${card.taskId} / ${card.runId}`);
			if (card.reason) text += `\n${theme.fg("error", card.reason)}`;
			if (expanded) {
				if (card.result?.output) text += `\n${theme.fg("toolOutput", card.result.output)}`;
				const evidence = card.validation?.evidence ?? [];
				if (evidence.length > 0) {
					text += `\n${theme.fg("muted", "Validation evidence:")}`;
					for (const item of evidence) text += `\n  ${theme.fg("dim", `- ${item}`)}`;
				}
				if ((card.limitations?.length ?? 0) > 0) {
					text += `\n${theme.fg("warning", `Limitations: ${card.limitations.join("; ")}`)}`;
				}
				if (card.workspace?.sessionFile) {
					text += `\n${theme.fg("dim", `Session: ${card.workspace.sessionFile}`)}`;
				}
			} else if (card.result?.output) {
				const preview =
					card.result.output.length > 120 ? `${card.result.output.slice(0, 120)}...` : card.result.output;
				text += `\n${theme.fg("toolOutput", preview)}`;
			}
			return new Text(text, 0, 0);
		},
	});

	pi.registerTool({
		name: "subagent_apply",
		label: "Subagent Apply",
		description: [
			"Execute controlled delivery or cleanup actions for a Delegated Task Run.",
			"Side Effects read and isolated-write need no per-file approval; controlled-delivery and external-action require a single-use Approval Policy confirmation in an active Pi UI.",
			'Use action "promote" to deliver a validated office Staged Artifact to its declared target after Approval Policy confirmation and Base State drift checks; target drift blocks and shows the current diff until re-confirmed, and no target is written without a single-use Approval Token.',
			'Use action "cleanup" to remove Supervisor-owned Task Run logs, session, Run Workspace and artifacts after user confirmation; without an active Pi UI confirmation the Task Run remains awaiting-approval and nothing is deleted, and cleanup never touches promoted or integrated target files.',
			"Approval credentials are minted and consumed inside the Supervisor and are never returned to the model or reusable after resume, retry, or parameter changes.",
			'"integrate" applies only an exact approved Reviewed Commit to its declared Base State target branch after Approval Policy confirmation, Base State and clean-workspace checks; target drift, dirty worktrees and conflicts are blocked without automatic rebase, merge, conflict resolution or force, and the Run Workspace is preserved.',
		].join(" "),
		parameters: SubagentApplyParams,

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const action = params.action;
			const sourceSession = getParentSessionId(ctx);
			const cwd = getSessionCwd(ctx);
			try {
				const forbidden = Object.keys(params ?? {}).find((key) => /token|secret|credential/i.test(key));
				if (forbidden) {
					const card = failedCard(
						"Approval credentials are issued internally and cannot be supplied to subagent_apply",
						"",
						"",
						{ taskId: params.taskId, runId: params.runId, sourceSession, status: "blocked" },
					);
					return {
						content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
						details: card,
					};
				}
				const agentDir = getAgentDir();
				const payload: Record<string, unknown> = { action, cwd, sourceSession };
				if (params.taskId) payload.taskId = params.taskId;
				if (params.runId) payload.runId = params.runId;
				if (params.target) payload.target = params.target;
				if (params.summaryOnly !== undefined) payload.summaryOnly = params.summaryOnly;
				if (params.mode !== undefined) payload.mode = params.mode;

				let card = (await callSupervisor(agentDir, "apply", payload)) as ResultCard;
				if (card.status === "awaiting-approval" && card.approval?.status === "pending") {
					const resolved = await resolvePendingApproval(agentDir, card, ctx, sourceSession, cwd);
					card = resolved.card;
				}
				notifyCompletionOnce(ctx, card, notifiedTasks);
				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const card = failedCard(reason, "", "", {
					taskId: params.taskId,
					runId: params.runId,
					sourceSession,
				});
				return {
					content: [{ type: "text", text: JSON.stringify(card, null, 2) }],
					details: card,
				};
			}
		},

		renderCall(args, theme, _context) {
			let text =
				theme.fg("toolTitle", theme.bold("subagent_apply ")) + theme.fg("accent", args.action || "cleanup");
			if (args.taskId) text += theme.fg("muted", ` ${args.taskId}`);
			if (args.target) text += theme.fg("dim", ` -> ${args.target}`);
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme, _context) {
			const card = result.details as ResultCard | undefined;
			if (!card) {
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}
			const statusColor = statusColorToken(card.status);
			let text =
				theme.fg(statusColor, card.status) +
				theme.fg("muted", ` ${card.taskId ?? ""} / ${card.runId ?? ""}`);
			if (card.reason) text += `\n${theme.fg("warning", card.reason)}`;
			if (expanded && card.approval) {
				text += `\n${theme.fg("dim", `Approval: ${JSON.stringify(card.approval)}`)}`;
			}
			if (card.cleanup) {
				text += `\n${theme.fg("dim", `Cleanup: ${card.cleanup.status ?? ""}`)}`;
			}
			return new Text(text, 0, 0);
		},
	});
}
