import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { Input, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { parseModelRef, readConfigSnapshot, resolveChoice, saveSubagentConfig, type RoleSelection, type SubagentConfig, type SubagentThinkingLevel, type TaskDefaults } from "./config.ts";
import { taskValidationError } from "./task.ts";

type ChatModel = Model<Api>;
type ReadyConfig = SubagentConfig & { defaults: TaskDefaults };
type Option<T> = { value: T; label: string; search?: string };
const modelRef = (model: ChatModel) => `${model.provider}/${model.id}`;
const asLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ");
export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function checkInteractive(ctx: ExtensionContext, name: string): boolean {
	if (ctx.mode !== "tui") {
		ctx.ui.notify(`${name} requires interactive Pi. Use subagent.json and the subagent tool in non-interactive mode.`, "error");
		return false;
	}
	if (!ctx.isIdle()) {
		ctx.ui.notify(`Wait for the parent Pi to finish before using ${name}.`, "warning");
		return false;
	}
	return true;
}

const OVERLAY = { width: "92%" as const, maxHeight: "90%" as const };

type ChoiceSettings<T> = { selected?: T; searchable?: boolean; toggleInheritance?: { active: boolean; inheritedValue: T } };

function choose<T>(ctx: ExtensionContext, title: string, options: Option<T>[], { selected, searchable = false, toggleInheritance }: ChoiceSettings<T> = {}): Promise<T | undefined> {
	return ctx.ui.custom<T | undefined>((tui, theme, keys, done) => {
		const search = searchable ? new Input({ prompt: "Filter: " }) : undefined;
		let visible = options;
		let index = Math.max(0, options.findIndex((option) => option.value === selected));
		let inherits = toggleInheritance?.active;
		return {
			get focused() { return search?.focused ?? false; },
			set focused(value: boolean) { if (search) search.focused = value; },
			invalidate() { search?.invalidate(); },
			render(width) {
				const height = Math.floor(tui.terminal.rows * 0.9);
				const searchRows = search?.render(width) ?? [];
				const heading = wrapTextWithAnsi(asLine(title), width).slice(-Math.max(1, height - searchRows.length - 2));
				const page = Math.min(10, Math.max(1, height - heading.length - searchRows.length - 1));
				let first = Math.max(0, Math.min(index - Math.floor(page / 2), visible.length - page));
				const items = visible.slice(first, first + page).map(({ label }, offset) => {
					const focused = first + offset === index;
					const text = asLine(label) + (toggleInheritance ? (inherits ? " (inherit)" : " (override)") : "");
					const content = search ? [text] : wrapTextWithAnsi(text, Math.max(1, width - 2));
					return content.map((line, row) => theme.fg(focused ? "accent" : "text", (focused && row === 0 ? "› " : "  ") + line));
				});
				// Keep the focused row visible even when long model references take multiple lines.
				let rowsUsed = items.reduce((sum, item) => sum + item.length, 0);
				while (items.length > 1 && rowsUsed > page) {
					if (index - first >= first + items.length - 1 - index) {
						rowsUsed -= items.shift()!.length;
						first++;
					} else rowsUsed -= items.pop()!.length;
				}
				const rows = items.flat().slice(-page);
				const navigation = toggleInheritance ? "Tab toggle inheritance" : "↑↓ select";
				const counter = visible.length > items.length ? `${index + 1}/${visible.length} · ` : "";
				return [
					...heading.map((line) => theme.fg("accent", line)), ...searchRows,
					...(rows.length ? rows : [theme.fg("muted", "No matches")]),
					theme.fg("muted", `${counter}${navigation} · Enter confirm · Esc back`),
				].map((line) => truncateToWidth(line, width));
			},
			handleInput(data) {
				if (keys.matches(data, "tui.select.cancel")) return done(undefined);
				if (keys.matches(data, "tui.select.confirm")) {
					if (visible[index]) done(toggleInheritance && inherits ? toggleInheritance.inheritedValue : visible[index].value);
					return;
				}
				if (toggleInheritance && keys.matches(data, "tui.input.tab")) inherits = !inherits;
				else if (keys.matches(data, "tui.select.up")) index = Math.max(0, index - 1);
				else if (keys.matches(data, "tui.select.down")) index = Math.max(0, Math.min(visible.length - 1, index + 1));
				else if (search) {
					const before = search.getValue();
					search.handleInput(data);
					if (before !== search.getValue()) {
						const filter = search.getValue().trim().toLowerCase();
						visible = options.filter((option) => `${option.label} ${option.search ?? ""}`.toLowerCase().includes(filter));
						index = 0;
					}
				}
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: OVERLAY, blocked: { kind: "question", message: title } });
}

function availableModels(ctx: ExtensionContext): ChatModel[] {
	return [...ctx.modelRegistry.getAvailable()].sort((a, b) => modelRef(a).localeCompare(modelRef(b)));
}

// Passing a fallback makes both fields independently inheritable for a role or a manual task.
async function pickSelection(ctx: ExtensionContext, title: string, models: ChatModel[], current: RoleSelection, fallback?: RoleSelection): Promise<RoleSelection | undefined> {
	if (!models.length) {
		ctx.ui.notify("No available chat models. Configure a model and credentials in Pi first.", "warning");
		return;
	}
	const inherit = "";
	const candidates = models.map((model) => ({ value: modelRef(model), label: modelRef(model), search: model.name }));
	if (fallback) candidates.unshift({ value: inherit, label: `Inherit model (${fallback.model?.ref ?? "not configured"})`, search: "" });
	const selected = await choose(ctx, `${title} · Model`, candidates, { selected: current.model?.ref ?? (fallback ? inherit : undefined), searchable: true });
	if (selected === undefined) return;
	const model = selected ? parseModelRef(selected) : undefined;
	const effective = model ?? fallback?.model;
	const info = models.find((candidate) => modelRef(candidate) === effective?.ref)
		?? (effective && ctx.modelRegistry.find(effective.provider, effective.modelId));
	if (!info) {
		ctx.ui.notify("The inherited model is unavailable. Select an available model first.", "warning");
		return;
	}
	const supported = getSupportedThinkingLevels(info);
	const levels: Option<SubagentThinkingLevel | "">[] = supported.map((level) => ({ value: level, label: level }));
	// Off is the only level for a non-reasoning model; inheritance is a separate choice.
	const toggleInheritance: ChoiceSettings<SubagentThinkingLevel | "">["toggleInheritance"] =
		fallback && supported.length === 1 && supported[0] === "off"
			? { active: current.thinkingLevel === undefined, inheritedValue: inherit } : undefined;
	if (fallback && !toggleInheritance) {
		levels.unshift({ value: inherit, label: `Inherit thinking (${clampThinkingLevel(info, fallback.thinkingLevel ?? "medium")})` });
	}
	const thinkingLevel = await choose<SubagentThinkingLevel | "">(ctx, `${title} · Thinking · ${modelRef(info)}`, levels, {
		selected: current.thinkingLevel ? clampThinkingLevel(info, current.thinkingLevel) : fallback ? inherit : clampThinkingLevel(info, "medium"),
		toggleInheritance,
	});
	if (thinkingLevel === undefined) return;
	return { ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) };
}

function describe(ctx: ExtensionContext, selection: RoleSelection, fallback?: RoleSelection): string {
	const model = selection.model ?? fallback?.model;
	const requested = selection.thinkingLevel ?? fallback?.thinkingLevel;
	const info = model && ctx.modelRegistry.find(model.provider, model.modelId);
	const level = info && requested ? clampThinkingLevel(info, requested) : requested;
	return `${model?.ref ?? "not set"}${fallback && !selection.model ? " (inherit)" : ""} · ${level ?? "not set"}${fallback && !selection.thinkingLevel ? " (inherit)" : ""}`;
}

export async function editSettings(ctx: ExtensionContext, path: string, roles: readonly string[]) {
	if (!checkInteractive(ctx, "/subagent-set")) return;
	try {
		const { config, text } = readConfigSnapshot(path, roles);
		const models = availableModels(ctx);
		if (!models.length) {
			ctx.ui.notify("No available chat models. Configure a model and credentials in Pi first.", "warning");
			return;
		}
		const parent: RoleSelection = { model: ctx.model && parseModelRef(modelRef(ctx.model)), thinkingLevel: ctx.thinkingLevel };
		const defaults = Symbol("defaults");
		const save = Symbol("save");
		type Setting = string | typeof defaults | typeof save;
		let focus: Setting = defaults;
		while (true) {
			const selected: Setting | undefined = await choose<Setting>(ctx, "Subagent settings", [
				{ value: defaults, label: `Shared defaults · ${describe(ctx, config.defaults ?? {})}` },
				...roles.map((role) => ({ value: role, label: `${role} · ${describe(ctx, config.roles[role] ?? {}, config.defaults ?? {})}` })),
				{ value: save, label: "Save settings" },
			], { selected: focus });
			if (selected === undefined) return;
			focus = selected;
			if (selected === save) {
				if (!config.defaults) {
					ctx.ui.notify("Choose shared defaults before saving.", "warning");
					focus = defaults;
					continue;
				}
				if (!models.some((model) => modelRef(model) === config.defaults?.model.ref)) {
					ctx.ui.notify("Choose an available shared default model before saving.", "warning");
					focus = defaults;
					continue;
				}
				saveSubagentConfig(path, { ...config, defaults: config.defaults }, text);
				ctx.ui.notify("Subagent settings saved.");
				return;
			}
			if (selected === defaults) {
				const picked = await pickSelection(ctx, "Shared defaults", models, config.defaults ?? parent);
				if (picked?.model && picked.thinkingLevel) config.defaults = { model: picked.model, thinkingLevel: picked.thinkingLevel };
				continue;
			}
			if (!config.defaults) {
				ctx.ui.notify("Choose shared defaults before editing role overrides.", "warning");
				focus = defaults;
				continue;
			}
			const picked = await pickSelection(ctx, selected, models, config.roles[selected] ?? {}, config.defaults);
			if (!picked) continue;
			if (picked.model || picked.thinkingLevel) config.roles[selected] = picked;
			else delete config.roles[selected];
		}
	} catch (error) {
		ctx.ui.notify(errorText(error), "error");
	}
}

export async function promptTask<Role extends string>(ctx: ExtensionContext, config: ReadyConfig, roles: readonly Role[], args: string) {
	const role = await choose(ctx, "Subagent · Role", roles.map((value) => ({ value, label: `${value} · ${describe(ctx, config.roles[value] ?? {}, config.defaults)}` })));
	if (!role) return;
	let task = args.trim();
	if (!task) {
		const entered = await ctx.ui.editor(`Task for ${role}`);
		if (entered === undefined) return;
		task = entered;
	}
	let override: RoleSelection = {};
	const inherited = resolveChoice({}, config.roles[role], config.defaults);
	const fallback = { model: inherited.modelRef, thinkingLevel: inherited.thinkingLevel };
	while (true) {
		const selected = await choose(ctx, `Subagent · ${role} · ${describe(ctx, override, fallback)}`, [
			{ value: "run", label: "Run task" },
			{ value: "task", label: `Edit task · ${asLine(task).slice(0, 100)}` },
			{ value: "model", label: "Change model / thinking for this task" },
		]);
		if (selected === undefined) return;
		if (selected === "run") {
			const error = taskValidationError(task);
			if (!error) return { role, task, model: override.model?.ref, thinkingLevel: override.thinkingLevel };
			ctx.ui.notify(error, "warning");
		} else if (selected === "task") {
			task = await ctx.ui.editor(`Task for ${role}`, task) ?? task;
		} else {
			override = await pickSelection(ctx, role, availableModels(ctx), override, fallback) ?? override;
		}
	}
}

export async function showManualRun<T>(ctx: ExtensionContext, run: (signal: AbortSignal, update: (text: string) => void) => Promise<T>): Promise<T> {
	const outcome = await ctx.ui.custom<{ result: T } | { error: unknown }>((tui, theme, keys, done) => {
		const controller = new AbortController();
		let progress = "Preparing subagent task";
		Promise.resolve().then(() => run(controller.signal, (text) => {
			progress = text;
			tui.requestRender();
		})).then((result) => done({ result }), (error) => done({ error }));
		return {
			invalidate() {},
			dispose() { controller.abort(); },
			render: (width) => [
				theme.fg("accent", asLine(controller.signal.aborted ? "Cancelling subagent task…" : progress)),
				theme.fg("muted", "Esc cancel"),
			].map((line) => truncateToWidth(line, width)),
			handleInput(data) {
				if (!keys.matches(data, "tui.select.cancel")) return;
				controller.abort();
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: OVERLAY });
	if ("error" in outcome) throw outcome.error;
	return outcome.result;
}
