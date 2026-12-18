import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, getSupportedThinkingLevels, type Api, type Model } from "@earendil-works/pi-ai";
import { Input, visibleWidth } from "@earendil-works/pi-tui";
import { parseModelRef, readConfigSnapshot, resolveChoice, saveSubagentConfig, type RoleSelection, type SubagentConfig, type SubagentThinkingLevel, type TaskDefaults } from "./config.ts";
import { taskValidationError } from "./task.ts";
import { FRAME_EXTRA, MIN_INNER, clampTop, framePanel, layoutPanelRows, panelInnerWidth, panelWidth, scrollPanel, type PanelRowSpec } from "./panel.ts";

type ChatModel = Model<Api>;
type ReadyConfig = SubagentConfig & { defaults: TaskDefaults };
type Option<T> = { value: T; label: string; search?: string };
type KeyMatcher = { matches(data: string, keybinding: string): boolean };
type DefaultsDraft = { model?: ReturnType<typeof parseModelRef>; thinkingLevel?: SubagentThinkingLevel };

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

type PickerState = {
	kind: string;
	anchor: string;
	options: Option<string>[];
	index: number;
	search?: Input;
	toggle?: { active: boolean };
};

type PickerToggle = { active: boolean };

function terminalSize(tui: unknown) {
	const terminal = (tui as { terminal?: { columns?: number; rows?: number } }).terminal;
	return { columns: terminal?.columns ?? 100, rows: terminal?.rows ?? 24 };
}

function overlayOptions(size: { width: number }) {
	return { width: size.width, maxHeight: "95%" as const, anchor: "center" as const, margin: 1 };
}

function fieldText(
	label: string,
	value: string,
	{ arrow = false, focused = false, theme, width, labelWidth = 13 }: {
		arrow?: boolean;
		focused?: boolean;
		theme: Theme;
		width: number;
		labelWidth?: number;
	},
): string {
	const labelText = focused ? theme.fg("accent", label) : theme.fg("muted", label);
	const pad = " ".repeat(Math.max(2, labelWidth - visibleWidth(label)));
	const valueText = focused ? theme.fg("accent", value) : theme.fg("text", value);
	const base = `${labelText}${pad}${valueText}`;
	if (!arrow) return base;
	const arrowText = theme.fg(focused ? "accent" : "muted", "›");
	if (visibleWidth(base) + 2 > width) return `${base} ${arrowText}`;
	const gap = Math.max(1, width - visibleWidth(base) - visibleWidth(arrowText));
	return `${base}${" ".repeat(gap)}${arrowText}`;
}

function sectionText(theme: Theme, text: string): string {
	return theme.fg("muted", text);
}

function filteredOptions(picker: PickerState): Option<string>[] {
	const query = picker.search?.getValue().trim().toLowerCase();
	if (!query) return picker.options;
	return picker.options.filter((option) => `${option.label} ${option.search ?? ""}`.toLowerCase().includes(query));
}

function pickerRowSpecs(picker: PickerState, width: number, theme: Theme): PanelRowSpec[] {
	const rows: PanelRowSpec[] = [];
	if (picker.search) {
		const lines = picker.search.render(Math.max(1, width - 2));
		for (const line of lines) rows.push({ text: `  ${line}`, raw: true });
	}
	const options = filteredOptions(picker);
	if (!options.length) {
		rows.push({ text: theme.fg("muted", "无匹配项") });
		return rows;
	}
	const maxVisible = 8;
	const start = Math.max(0, Math.min(picker.index - Math.floor(maxVisible / 2), options.length - maxVisible));
	const visible = options.slice(start, start + maxVisible);
	for (const [offset, option] of visible.entries()) {
		const index = start + offset;
		const selected = index === picker.index;
		const suffix = picker.toggle ? (picker.toggle.active ? " (inherit)" : " (override)") : "";
		const text = asLine(`${option.label}${suffix}`);
		rows.push({ text: selected ? theme.fg("accent", text) : text, focus: selected, anchor: selected });
	}
	if (options.length > maxVisible) {
		rows.push({ text: theme.fg("muted", `${picker.index + 1}/${options.length}`) });
	}
	return rows;
}

function pickerHint(picker: PickerState): string {
	if (picker.search) return "键入筛选 · ↑↓ 选择 · Enter 确认 · Esc 返回";
	if (picker.toggle) return "↑↓ 选择 · Tab 切换继承 · Enter 确认 · Esc 返回";
	return "↑↓ 选择 · Enter 确认 · Esc 返回";
}

function openPickerState(kind: string, anchor: string, options: Option<string>[], selected: string | undefined, searchable = false, toggle?: PickerToggle): PickerState {
	const search = searchable ? new Input({ prompt: "筛选: " }) : undefined;
	if (search) search.focused = true;
	const index = Math.max(0, options.findIndex((option) => option.value === selected));
	return { kind, anchor, options, index, ...(search ? { search } : {}), ...(toggle ? { toggle } : {}) };
}

function closePickerState(picker: PickerState | undefined) {
	if (picker?.search) picker.search.focused = false;
}

function handlePickerInput(
	picker: PickerState,
	data: string,
	keys: KeyMatcher,
	onConfirm: (value: string) => void,
	onClose: () => void,
): boolean {
	if (keys.matches(data, "tui.select.cancel")) {
		onClose();
		return true;
	}
	if (keys.matches(data, "tui.select.confirm")) {
		const options = filteredOptions(picker);
		const option = options[picker.index];
		if (option) onConfirm(option.value);
		return true;
	}
	if (picker.toggle && keys.matches(data, "tui.input.tab")) {
		picker.toggle.active = !picker.toggle.active;
		return true;
	}
	const options = filteredOptions(picker);
	if (keys.matches(data, "tui.select.up")) {
		if (options.length) picker.index = (picker.index - 1 + options.length) % options.length;
		return true;
	}
	if (keys.matches(data, "tui.select.down")) {
		if (options.length) picker.index = (picker.index + 1) % options.length;
		return true;
	}
	if (picker.search) {
		const before = picker.search.getValue();
		picker.search.handleInput(data);
		if (before !== picker.search.getValue()) picker.index = 0;
		return true;
	}
	return false;
}

function availableModels(ctx: ExtensionContext): ChatModel[] {
	return [...ctx.modelRegistry.getAvailable()].sort((a, b) => modelRef(a).localeCompare(modelRef(b)));
}

function clampThinking(ctx: ExtensionContext, model: ReturnType<typeof parseModelRef> | undefined, level: SubagentThinkingLevel | undefined): SubagentThinkingLevel | undefined {
	const info = model && ctx.modelRegistry.find(model.provider, model.modelId);
	return level && info ? clampThinkingLevel(info, level) : level;
}

function roleSummary(ctx: ExtensionContext, selection: RoleSelection, defaults: DefaultsDraft): string {
	const model = selection.model ?? defaults.model;
	const requested = selection.thinkingLevel ?? defaults.thinkingLevel;
	const level = clampThinking(ctx, model, requested);
	return `${selection.model ? `模型 ${selection.model.ref}` : "模型继承"} · ${selection.thinkingLevel ? `思考档 ${level}` : "思考档继承"}`;
}

type SettingsFocus = "defaults-model" | "defaults-thinking" | "save" | `role:${string}`;
type RoleFocus = "model" | "thinking" | "clear" | "back";

class SettingsPanel {
	private config: SubagentConfig;
	private defaults: DefaultsDraft;
	private focus: SettingsFocus = "defaults-model";
	private mode: "main" | "role" = "main";
	private activeRole: string | undefined;
	private roleFocus: RoleFocus = "model";
	private picker: PickerState | undefined;
	private message: string | undefined;
	private top = 0;
	private readonly ctx: ExtensionContext;
	private readonly path: string;
	private readonly roles: readonly string[];
	private readonly models: ChatModel[];
	private readonly text: string | undefined;
	private readonly parentModel: ReturnType<typeof parseModelRef> | undefined;
	private readonly parentThinkingLevel: SubagentThinkingLevel | undefined;
	private readonly theme: Theme;
	private readonly tui: unknown;
	private readonly done: (result: "saved" | undefined) => void;
	private readonly keys: KeyMatcher;

	constructor(ctx: ExtensionContext, path: string, roles: readonly string[], models: ChatModel[], config: SubagentConfig, text: string | undefined, parentModel: ReturnType<typeof parseModelRef> | undefined, parentThinkingLevel: SubagentThinkingLevel | undefined, theme: Theme, tui: unknown, done: (result: "saved" | undefined) => void, keys: KeyMatcher) {
		this.ctx = ctx;
		this.path = path;
		this.roles = roles;
		this.models = models;
		this.text = text;
		this.parentModel = parentModel;
		this.parentThinkingLevel = parentThinkingLevel;
		this.theme = theme;
		this.tui = tui;
		this.done = done;
		this.keys = keys;
		this.config = config;
		this.defaults = { ...(config.defaults ?? {}) };
	}

	private requestRender() {
		(this.tui as { requestRender(): void }).requestRender();
	}

	private selectableKeys(): string[] {
		return this.mode === "main"
			? ["defaults-model", "defaults-thinking", ...this.roles.map((role) => `role:${role}`), "save"]
			: ["model", "thinking", "clear", "back"];
	}

	private moveFocus(delta: number) {
		this.message = undefined;
		const keys = this.selectableKeys();
		const current = this.mode === "main" ? this.focus : this.roleFocus;
		const index = Math.max(0, keys.indexOf(current));
		const next = keys[(index + delta + keys.length) % keys.length]!;
		if (this.mode === "main") this.focus = next as SettingsFocus;
		else this.roleFocus = next as RoleFocus;
	}

	private openPicker(picker: PickerState) {
		closePickerState(this.picker);
		this.picker = picker;
		this.message = undefined;
		this.requestRender();
	}

	private closePicker() {
		closePickerState(this.picker);
		this.picker = undefined;
		this.requestRender();
	}

	private roleSelection(role: string): RoleSelection {
		return this.config.roles[role] ?? {};
	}

	private normalizeRole(role: string) {
		const selection = this.config.roles[role];
		if (!selection || (selection.model === undefined && selection.thinkingLevel === undefined)) delete this.config.roles[role];
	}

	private applyPicker(value: string) {
		const picker = this.picker;
		if (!picker) return;
		const inherited = picker.toggle?.active ?? false;
		const selectedValue = inherited ? "" : value;
		switch (picker.kind) {
			case "defaults-model": {
				const model = parseModelRef(selectedValue);
				if (model) this.defaults.model = model;
				break;
			}
			case "defaults-thinking":
				if (selectedValue) this.defaults.thinkingLevel = selectedValue as SubagentThinkingLevel;
				break;
			case "role-model":
				if (this.activeRole) {
					const selection = this.roleSelection(this.activeRole);
					if (selectedValue) selection.model = parseModelRef(selectedValue);
					else delete selection.model;
					this.config.roles[this.activeRole] = selection;
					this.normalizeRole(this.activeRole);
				}
				break;
			case "role-thinking":
				if (this.activeRole) {
					const selection = this.roleSelection(this.activeRole);
					if (selectedValue) selection.thinkingLevel = selectedValue as SubagentThinkingLevel;
					else delete selection.thinkingLevel;
					this.config.roles[this.activeRole] = selection;
					this.normalizeRole(this.activeRole);
				}
				break;
		}
		closePickerState(this.picker);
		this.picker = undefined;
		this.message = undefined;
		this.requestRender();
	}

	private openDefaultsModelPicker() {
		if (!this.models.length) {
			this.message = "没有可用的聊天模型，请先在 Pi 中配置模型和凭据。";
			this.requestRender();
			return;
		}
		const selected = this.defaults.model?.ref ?? (this.parentModel && this.models.some((model) => modelRef(model) === this.parentModel?.ref) ? this.parentModel.ref : undefined);
		this.openPicker(openPickerState("defaults-model", "defaults-model", this.models.map((model) => ({ value: modelRef(model), label: modelRef(model), search: model.name })), selected, true));
	}

	private openDefaultsThinkingPicker() {
		const model = this.defaults.model;
		const info = (model && this.models.find((candidate) => modelRef(candidate) === model.ref)) ?? (model && this.ctx.modelRegistry.find(model.provider, model.modelId));
		if (!info) {
			this.message = model ? "共享默认模型不可用，请先重新选择模型。" : "先选择共享默认模型。";
			this.requestRender();
			return;
		}
		const levels = getSupportedThinkingLevels(info);
		const inheritedParent = this.defaults.model?.ref === this.parentModel?.ref ? this.parentThinkingLevel : undefined;
		const selected = this.defaults.thinkingLevel ? clampThinkingLevel(info, this.defaults.thinkingLevel) : clampThinkingLevel(info, inheritedParent ?? "medium");
		this.openPicker(openPickerState("defaults-thinking", "defaults-thinking", levels.map((level) => ({ value: level, label: level })), selected));
	}

	private openRoleModelPicker() {
		if (!this.activeRole) return;
		const fallback = this.defaults.model;
		const options: Option<string>[] = [];
		if (fallback) options.push({ value: "", label: `继承模型 (${fallback.ref})` });
		options.push(...this.models.map((model) => ({ value: modelRef(model), label: modelRef(model), search: model.name })));
		const selected = this.roleSelection(this.activeRole).model?.ref ?? "";
		this.openPicker(openPickerState("role-model", "role-model", options, selected, true));
	}

	private openRoleThinkingPicker() {
		if (!this.activeRole) return;
		const selection = this.roleSelection(this.activeRole);
		const effectiveModel = selection.model ?? this.defaults.model;
		const info = effectiveModel && (this.models.find((model) => modelRef(model) === effectiveModel.ref) ?? this.ctx.modelRegistry.find(effectiveModel.provider, effectiveModel.modelId));
		if (!info) {
			this.message = effectiveModel ? "当前模型不可用，请先重新选择模型。" : "先设置共享默认模型。";
			this.requestRender();
			return;
		}
		const supported = getSupportedThinkingLevels(info);
		const inherited = clampThinkingLevel(info, this.defaults.thinkingLevel ?? "medium");
		if (supported.length === 1 && supported[0] === "off") {
			this.openPicker(openPickerState("role-thinking", "role-thinking", [{ value: "off", label: "off" }], "off", false, { active: selection.thinkingLevel === undefined }));
			return;
		}
		const options: Option<string>[] = [{ value: "", label: `继承思考档 (${inherited})` }, ...supported.map((level) => ({ value: level, label: level }))];
		const selected = selection.thinkingLevel ? clampThinkingLevel(info, selection.thinkingLevel) : "";
		this.openPicker(openPickerState("role-thinking", "role-thinking", options, selected));
	}

	private confirm() {
		if (this.mode === "main") {
			if (this.focus === "defaults-model") return this.openDefaultsModelPicker();
			if (this.focus === "defaults-thinking") return this.openDefaultsThinkingPicker();
			if (this.focus === "save") return this.save();
			const role = this.focus.startsWith("role:") ? this.focus.slice("role:".length) : undefined;
			if (role) {
				this.activeRole = role;
				this.mode = "role";
				this.roleFocus = "model";
				this.message = undefined;
				this.requestRender();
			}
			return;
		}
		if (this.roleFocus === "model") return this.openRoleModelPicker();
		if (this.roleFocus === "thinking") return this.openRoleThinkingPicker();
		if (this.roleFocus === "clear") {
			if (this.activeRole) delete this.config.roles[this.activeRole];
			const role = this.activeRole;
			this.mode = "main";
			this.activeRole = undefined;
			if (role) this.focus = `role:${role}` as SettingsFocus;
			this.message = "已恢复角色继承，保存后生效。";
			this.requestRender();
			return;
		}
		this.mode = "main";
		this.activeRole = undefined;
		this.message = undefined;
		this.requestRender();
	}

	private save() {
		if (!this.defaults.model || !this.defaults.thinkingLevel) {
			this.message = "先设置共享默认模型和思考档。";
			this.focus = this.defaults.model ? "defaults-thinking" : "defaults-model";
			this.requestRender();
			return;
		}
		if (!this.models.some((model) => modelRef(model) === this.defaults.model?.ref)) {
			this.message = "共享默认模型不可用，请重新选择。";
			this.focus = "defaults-model";
			this.requestRender();
			return;
		}
		try {
			saveSubagentConfig(this.path, { ...this.config, defaults: { model: this.defaults.model, thinkingLevel: this.defaults.thinkingLevel } }, this.text);
			this.done("saved");
		} catch (error) {
			this.message = errorText(error);
			this.requestRender();
		}
	}

	invalidate() {
		this.picker?.search?.invalidate();
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - FRAME_EXTRA);
		const rowWidth = Math.max(1, inner - 2);
		const theme = this.theme;
		const rows: PanelRowSpec[] = [];
		const activePicker = this.picker;
		const pushRow = (spec: PanelRowSpec, id?: string) => {
			rows.push(spec);
			if (activePicker && id === activePicker.anchor) rows.push(...pickerRowSpecs(activePicker, rowWidth, theme));
		};
		const title = this.mode === "main" ? "子任务设置 · /subagent-set" : `子任务设置 · ${this.activeRole ?? ""}`;
		const hint = this.mode === "main" ? "↑↓ 移动 · Enter 编辑/保存 · Esc 退出" : "↑↓ 移动 · Enter 编辑/返回 · Esc 返回";
		if (this.mode === "main") {
			rows.push({ blank: true });
			pushRow({ text: sectionText(theme, "共享默认") });
			const anchorFocus = !activePicker && !this.message;
			const modelFocused = !activePicker && this.focus === "defaults-model";
			pushRow({
				text: fieldText("模型", this.defaults.model?.ref ?? "未设置 · Enter 选择", { arrow: true, focused: modelFocused, theme, width: rowWidth }),
				focus: modelFocused,
				anchor: anchorFocus && modelFocused,
			}, "defaults-model");
			const thinkingFocused = !activePicker && this.focus === "defaults-thinking";
			pushRow({
				text: fieldText("思考档", this.defaults.model ? (this.defaults.thinkingLevel ?? "未设置 · Enter 选择") : "先选择模型", { arrow: true, focused: thinkingFocused, theme, width: rowWidth }),
				focus: thinkingFocused,
				anchor: anchorFocus && thinkingFocused,
			}, "defaults-thinking");
			rows.push({ blank: true });
			pushRow({ text: sectionText(theme, "角色覆盖") });
			for (const role of this.roles) {
				const focused = !activePicker && this.focus === `role:${role}`;
				pushRow({
					text: fieldText(role, roleSummary(this.ctx, this.roleSelection(role), this.defaults), { focused, theme, width: rowWidth }),
					focus: focused,
					anchor: anchorFocus && focused,
				}, `role:${role}`);
			}
			rows.push({ blank: true });
			const saveFocused = !activePicker && this.focus === "save";
			pushRow({ text: saveFocused ? theme.fg("accent", "保存设置") : "保存设置", focus: saveFocused, anchor: anchorFocus && saveFocused }, "save");
		} else {
			const role = this.activeRole ?? "";
			const selection = this.roleSelection(role);
			rows.push({ blank: true });
			rows.push({ text: sectionText(theme, "角色覆盖") });
			const anchorFocus = !activePicker && !this.message;
			const modelFocused = !activePicker && this.roleFocus === "model";
			const effectiveModel = selection.model ?? this.defaults.model;
			pushRow({
				text: fieldText("模型", selection.model ? `${selection.model.ref}（覆盖）` : `继承 · ${this.defaults.model?.ref ?? "未设置"}`, { arrow: true, focused: modelFocused, theme, width: rowWidth }),
				focus: modelFocused,
				anchor: anchorFocus && modelFocused,
			}, "role-model");
			const thinkingFocused = !activePicker && this.roleFocus === "thinking";
			const inheritedThinking = clampThinking(this.ctx, effectiveModel, selection.thinkingLevel ?? this.defaults.thinkingLevel);
			pushRow({
				text: fieldText("思考档", selection.thinkingLevel ? `${inheritedThinking ?? selection.thinkingLevel}（覆盖）` : `继承 · ${inheritedThinking ?? this.defaults.thinkingLevel ?? "未设置"}`, { arrow: true, focused: thinkingFocused, theme, width: rowWidth }),
				focus: thinkingFocused,
				anchor: anchorFocus && thinkingFocused,
			}, "role-thinking");
			rows.push({ blank: true });
			const clearFocused = !activePicker && this.roleFocus === "clear";
			pushRow({ text: clearFocused ? theme.fg("accent", "清除角色覆盖") : "清除角色覆盖", focus: clearFocused, anchor: anchorFocus && clearFocused }, "clear");
			const backFocused = !activePicker && this.roleFocus === "back";
			pushRow({ text: backFocused ? theme.fg("accent", "返回") : "返回", focus: backFocused, anchor: anchorFocus && backFocused }, "back");
		}
		if (this.message) {
			rows.push({ blank: true });
			rows.push({ text: theme.fg("warning", this.message), anchor: true });
		}
		const layout = layoutPanelRows(rows, inner, theme);
		const scrolled = scrollPanel(layout, terminalSize(this.tui).rows, this.top);
		this.top = scrolled.top;
		const footerHint = `${activePicker ? pickerHint(activePicker) : hint}${scrolled.position}`;
		return framePanel(title, scrolled.lines, footerHint, width, theme);
	}

	handleInput(data: string) {
		const keys = this.keys;
		if (this.picker) {
			const picker = this.picker;
			if (handlePickerInput(picker, data, keys, (value) => this.applyPicker(value), () => this.closePicker())) {
				this.requestRender();
				return;
			}
			this.requestRender();
			return;
		}
		if (keys.matches(data, "tui.select.cancel")) {
			if (this.mode === "role") {
				this.mode = "main";
				this.activeRole = undefined;
				this.message = undefined;
				this.requestRender();
			} else {
				this.done(undefined);
			}
			return;
		}
		if (keys.matches(data, "tui.select.confirm")) {
			this.confirm();
			this.requestRender();
			return;
		}
		if (keys.matches(data, "tui.select.up")) this.moveFocus(-1);
		else if (keys.matches(data, "tui.select.down")) this.moveFocus(1);
		this.requestRender();
	}

}

export async function editSettings(ctx: ExtensionContext, path: string, roles: readonly string[]) {
	if (!checkInteractive(ctx, "/subagent-set")) return;
	try {
		const snapshot = readConfigSnapshot(path, roles);
		const models = availableModels(ctx);
		const size = { width: MIN_INNER + FRAME_EXTRA };
		const saved = await ctx.ui.custom<"saved" | undefined>((tui, theme, keys, done) => {
			size.width = panelWidth(terminalSize(tui).columns);
			return new SettingsPanel(ctx, path, roles, models, snapshot.config, snapshot.text, ctx.model && parseModelRef(modelRef(ctx.model)), ctx.thinkingLevel, theme, tui, done, keys);
		}, {
			overlay: true,
			overlayOptions: () => overlayOptions(size),
			blocked: { kind: "question", message: "Subagent settings" },
		});
		if (saved === "saved") ctx.ui.notify("Subagent settings saved.");
	} catch (error) {
		ctx.ui.notify(errorText(error), "error");
	}
}

type TaskFocus = "role" | "model" | "thinking" | "task" | "run";
type TaskOutcome =
	| { type: "run"; request: { role: string; task: string; model?: string; thinkingLevel?: SubagentThinkingLevel } }
	| { type: "edit-task"; task: string; role: string; override: RoleSelection; focus: TaskFocus };

class TaskPanel {
	private picker: PickerState | undefined;
	private message: string | undefined;
	private top = 0;
	private readonly ctx: ExtensionContext;
	private readonly config: ReadyConfig;
	private readonly roles: readonly string[];
	private readonly models: ChatModel[];
	private role: string;
	private task: string;
	private override: RoleSelection;
	private focus: TaskFocus;
	private readonly theme: Theme;
	private readonly tui: unknown;
	private readonly done: (result: TaskOutcome | undefined) => void;
	private readonly keys: KeyMatcher;

	constructor(ctx: ExtensionContext, config: ReadyConfig, roles: readonly string[], models: ChatModel[], role: string, task: string, override: RoleSelection, focus: TaskFocus, theme: Theme, tui: unknown, done: (result: TaskOutcome | undefined) => void, keys: KeyMatcher) {
		this.ctx = ctx;
		this.config = config;
		this.roles = roles;
		this.models = models;
		this.role = role;
		this.task = task;
		this.override = override;
		this.focus = focus;
		this.theme = theme;
		this.tui = tui;
		this.done = done;
		this.keys = keys;
	}

	private requestRender() {
		(this.tui as { requestRender(): void }).requestRender();
	}

	private baseSelection(): RoleSelection {
		return this.config.roles[this.role] ?? {};
	}

	private effective(): { modelRef: NonNullable<RoleSelection["model"]>; thinkingLevel: SubagentThinkingLevel } {
		return resolveChoice(this.override, this.baseSelection(), this.config.defaults);
	}

	private marker(field: "model" | "thinking"): string {
		const key = field === "model" ? "model" : "thinkingLevel";
		return this.override[key] ? "本次覆盖" : this.baseSelection()[key] ? "角色覆盖" : "继承";
	}

	private moveFocus(delta: number) {
		this.message = undefined;
		const keys: TaskFocus[] = ["role", "model", "thinking", "task", "run"];
		const index = Math.max(0, keys.indexOf(this.focus));
		this.focus = keys[(index + delta + keys.length) % keys.length]!;
	}

	private openPicker(picker: PickerState) {
		closePickerState(this.picker);
		this.picker = picker;
		this.message = undefined;
		this.requestRender();
	}

	private closePicker() {
		closePickerState(this.picker);
		this.picker = undefined;
		this.requestRender();
	}

	private openRolePicker() {
		this.openPicker(openPickerState("task-role", "role", this.roles.map((role) => ({ value: role, label: role })), this.role));
	}

	private openModelPicker() {
		const inherited = this.baseSelection().model ?? this.config.defaults.model;
		const options: Option<string>[] = [{ value: "", label: `继承模型 (${inherited.ref})` }, ...this.models.map((model) => ({ value: modelRef(model), label: modelRef(model), search: model.name }))];
		this.openPicker(openPickerState("task-model", "model", options, this.override.model?.ref ?? "", true));
	}

	private openThinkingPicker() {
		const effective = this.effective();
		const info = this.models.find((model) => modelRef(model) === effective.modelRef.ref) ?? this.ctx.modelRegistry.find(effective.modelRef.provider, effective.modelRef.modelId);
		if (!info) {
			this.message = "当前模型不可用，请先重新选择模型。";
			this.requestRender();
			return;
		}
		const supported = getSupportedThinkingLevels(info);
		const inherited = clampThinkingLevel(info, this.baseSelection().thinkingLevel ?? this.config.defaults.thinkingLevel);
		if (supported.length === 1 && supported[0] === "off") {
			this.openPicker(openPickerState("task-thinking", "thinking", [{ value: "off", label: "off" }], "off", false, { active: this.override.thinkingLevel === undefined }));
			return;
		}
		const options: Option<string>[] = [{ value: "", label: `继承思考档 (${inherited})` }, ...supported.map((level) => ({ value: level, label: level }))];
		const selected = this.override.thinkingLevel ? clampThinkingLevel(info, this.override.thinkingLevel) : "";
		this.openPicker(openPickerState("task-thinking", "thinking", options, selected));
	}

	private applyPicker(value: string) {
		const picker = this.picker;
		if (!picker) return;
		const inherited = picker.toggle?.active ?? false;
		const selectedValue = inherited ? "" : value;
		if (picker.kind === "task-role") {
			if (selectedValue && this.roles.includes(selectedValue)) {
				this.role = selectedValue;
				this.override = {};
			}
			this.focus = "role";
		} else if (picker.kind === "task-model") {
			if (selectedValue) this.override.model = parseModelRef(selectedValue);
			else delete this.override.model;
			this.focus = "model";
		} else if (picker.kind === "task-thinking") {
			if (selectedValue) this.override.thinkingLevel = selectedValue as SubagentThinkingLevel;
			else delete this.override.thinkingLevel;
			this.focus = "thinking";
		}
		closePickerState(this.picker);
		this.picker = undefined;
		this.message = undefined;
		this.requestRender();
	}

	private confirm() {
		if (this.focus === "role") return this.openRolePicker();
		if (this.focus === "model") return this.openModelPicker();
		if (this.focus === "thinking") return this.openThinkingPicker();
		if (this.focus === "task") {
			this.done({ type: "edit-task", task: this.task, role: this.role, override: this.override, focus: this.focus });
			return;
		}
		const error = taskValidationError(this.task);
		if (error) {
			this.message = error;
			this.requestRender();
			return;
		}
		this.done({
			type: "run",
			request: {
				role: this.role,
				task: this.task,
				...(this.override.model ? { model: this.override.model.ref } : {}),
				...(this.override.thinkingLevel ? { thinkingLevel: this.override.thinkingLevel } : {}),
			},
		});
	}

	invalidate() {
		this.picker?.search?.invalidate();
	}

	render(width: number): string[] {
		const inner = Math.max(1, width - FRAME_EXTRA);
		const rowWidth = Math.max(1, inner - 2);
		const theme = this.theme;
		const rows: PanelRowSpec[] = [];
		const activePicker = this.picker;
		const pushRow = (spec: PanelRowSpec, id?: string) => {
			rows.push(spec);
			if (activePicker && id === activePicker.anchor) rows.push(...pickerRowSpecs(activePicker, rowWidth, theme));
		};
		const effective = this.effective();
		const thinking = clampThinking(this.ctx, effective.modelRef, effective.thinkingLevel) ?? effective.thinkingLevel;
		rows.push({ blank: true });
		const anchorFocus = !activePicker && !this.message;
		const roleFocused = !activePicker && this.focus === "role";
		pushRow({
			text: fieldText("角色", this.role, { arrow: true, focused: roleFocused, theme, width: rowWidth }),
			focus: roleFocused,
			anchor: anchorFocus && roleFocused,
		}, "role");
		const modelFocused = !activePicker && this.focus === "model";
		pushRow({
			text: fieldText("模型", `${effective.modelRef.ref}（${this.marker("model")}）`, { arrow: true, focused: modelFocused, theme, width: rowWidth }),
			focus: modelFocused,
			anchor: anchorFocus && modelFocused,
		}, "model");
		const thinkingFocused = !activePicker && this.focus === "thinking";
		pushRow({
			text: fieldText("思考档", `${thinking}（${this.marker("thinking")}）`, { arrow: true, focused: thinkingFocused, theme, width: rowWidth }),
			focus: thinkingFocused,
			anchor: anchorFocus && thinkingFocused,
		}, "thinking");
		rows.push({ blank: true });
		rows.push({ text: sectionText(theme, "任务") });
		const taskFocused = !activePicker && this.focus === "task";
		const taskText = this.task ? asLine(this.task) : "（未填写 · Enter 编辑）";
		pushRow({
			text: taskFocused ? theme.fg("accent", taskText) : taskText,
			focus: taskFocused,
			anchor: anchorFocus && taskFocused,
		}, "task");
		rows.push({ blank: true });
		const runFocused = !activePicker && this.focus === "run";
		pushRow({ text: runFocused ? theme.fg("accent", "开始运行") : "开始运行", focus: runFocused, anchor: anchorFocus && runFocused }, "run");
		if (this.message) {
			rows.push({ blank: true });
			rows.push({ text: theme.fg("warning", this.message), anchor: true });
		}
		const layout = layoutPanelRows(rows, inner, theme);
		const scrolled = scrollPanel(layout, terminalSize(this.tui).rows, this.top);
		this.top = scrolled.top;
		const hint = `${activePicker ? pickerHint(activePicker) : "↑↓ 移动 · Enter 编辑/运行 · Esc 退出"}${scrolled.position}`;
		return framePanel("手动派发 · /subagent", scrolled.lines, hint, width, theme);
	}

	handleInput(data: string) {
		const keys = this.keys;
		if (this.picker) {
			const picker = this.picker;
			handlePickerInput(picker, data, keys, (value) => this.applyPicker(value), () => this.closePicker());
			this.requestRender();
			return;
		}
		if (keys.matches(data, "tui.select.cancel")) {
			this.done(undefined);
			return;
		}
		if (keys.matches(data, "tui.select.confirm")) {
			this.confirm();
			this.requestRender();
			return;
		}
		if (keys.matches(data, "tui.select.up")) this.moveFocus(-1);
		else if (keys.matches(data, "tui.select.down")) this.moveFocus(1);
		this.requestRender();
	}

}

export async function promptTask<Role extends string>(ctx: ExtensionContext, config: ReadyConfig, roles: readonly Role[], args: string) {
	let state: { role: string; task: string; override: RoleSelection; focus: TaskFocus } = {
		role: roles[0] ?? "scout",
		task: args.trim(),
		override: {},
		focus: "role",
	};
	while (true) {
		const size = { width: MIN_INNER + FRAME_EXTRA };
		const models = availableModels(ctx);
		const outcome = await ctx.ui.custom<TaskOutcome | undefined>((tui, theme, keys, done) => {
			size.width = panelWidth(terminalSize(tui).columns);
			return new TaskPanel(ctx, config, roles, models, state.role, state.task, state.override, state.focus, theme, tui, done, keys);
		}, {
			overlay: true,
			overlayOptions: () => overlayOptions(size),
			blocked: { kind: "question", message: "Subagent task" },
		});
		if (!outcome) return;
		if (outcome.type === "run") return outcome.request;
		state = { ...state, task: outcome.task, role: outcome.role, override: outcome.override, focus: outcome.focus };
		const entered = await ctx.ui.editor(`Task for ${state.role}`, state.task);
		if (entered !== undefined) state.task = entered;
		state.focus = "task";
	}
}

export type ManualProgress = {
	role: string;
	phase: string;
	model?: string;
	thinkingLevel?: string;
	current?: { tool: string; target?: string };
	recent?: { tool: string; target?: string; status: "completed" | "failed" };
	usage?: { input: number; output: number; cacheHitRate?: number };
	slow?: boolean;
};

function phaseLabel(phase: string | undefined): string {
	switch (phase) {
		case "queued": return "等待并发槽位";
		case "preparing": return "准备子 Pi";
		case "creating-worktree": return "创建 worktree";
		case "child": return "子 Pi 正在运行";
		case "creating-candidate": return "生成候选提交";
		default: return "准备子任务";
	}
}

function activityLabel(progress: ManualProgress | undefined): string {
	if (!progress) return "等待子 Pi";
	const { current, recent } = progress;
	if (current) return `${current.tool}${current.target ? ` ${current.target}` : ""}`;
	if (recent) return `最近 ${recent.tool}${recent.target ? ` ${recent.target}` : ""}（${recent.status === "failed" ? "失败" : "完成"}）`;
	return "等待子 Pi";
}

function usageLabel(usage: ManualProgress["usage"]): string {
	if (!usage) return "—";
	const hit = usage.cacheHitRate === undefined ? "n/a" : `${Math.round(usage.cacheHitRate * 100)}%`;
	return `输入 ${usage.input} · 输出 ${usage.output} · 缓存命中 ${hit}`;
}

export async function showManualRun<T>(ctx: ExtensionContext, run: (signal: AbortSignal, update: (progress: ManualProgress) => void) => Promise<T>): Promise<T> {
	const size = { width: MIN_INNER + FRAME_EXTRA };
	const outcome = await ctx.ui.custom<{ result: T } | { error: unknown }>((tui, theme, keys, done) => {
		size.width = panelWidth(terminalSize(tui).columns);
		const controller = new AbortController();
		let progress: ManualProgress | undefined;
		let top = 0;
		let lastLineCount = 0;
		let lastViewport = 1;
		Promise.resolve().then(() => run(controller.signal, (next) => {
			progress = next;
			tui.requestRender();
		})).then((result) => done({ result }), (error) => done({ error }));
		return {
			invalidate() {},
			dispose() { controller.abort(); },
			render(width) {
				const inner = Math.max(1, width - FRAME_EXTRA);
				const rowWidth = Math.max(1, inner - 2);
				const aborted = controller.signal.aborted;
				const rows: PanelRowSpec[] = [{ blank: true }];
				const add = (label: string, value: string) => rows.push({ text: fieldText(label, value, { focused: false, theme, width: rowWidth }) });
				add("角色", progress?.role ?? "—");
				add("模型", progress?.model ? `${progress.model}${progress.thinkingLevel ? ` · ${progress.thinkingLevel}` : ""}` : "—");
				add("阶段", `${aborted ? "正在取消…" : phaseLabel(progress?.phase)}${progress?.slow && !aborted ? " · 已运行 90 秒以上" : ""}`);
				add("当前", aborted ? "等待子任务收尾" : activityLabel(progress));
				add("用量", usageLabel(progress?.usage));
				rows.push({ blank: true });
				const layout = layoutPanelRows(rows, inner, theme);
				const scrolled = scrollPanel(layout, terminalSize(tui).rows, top);
				top = scrolled.top;
				lastLineCount = layout.lines.length;
				lastViewport = scrolled.viewport;
				const scrollHint = lastLineCount > lastViewport ? "↑↓ 滚动 · " : "";
				const hint = `${scrollHint}${aborted ? "等待子任务收尾" : "Esc 取消本次任务"}${scrolled.position}`;
				return framePanel(aborted ? "正在取消子任务" : "子任务运行中", scrolled.lines, hint, width, theme);
			},
			handleInput(data: string) {
				if (keys.matches(data, "tui.select.cancel")) {
					if (!controller.signal.aborted) {
						controller.abort();
						tui.requestRender();
					}
					return;
				}
				const page = Math.max(1, lastViewport - 1);
				const delta = keys.matches(data, "tui.select.up") ? -1
					: keys.matches(data, "tui.select.down") ? 1
					: keys.matches(data, "tui.select.pageUp") ? -page
					: keys.matches(data, "tui.select.pageDown") ? page
					: 0;
				if (!delta) return;
				top = clampTop(top + delta, lastLineCount, lastViewport);
				tui.requestRender();
			},
		};
	}, { overlay: true, overlayOptions: () => overlayOptions(size) });
	if ("error" in outcome) throw outcome.error;
	return outcome.result;
}
