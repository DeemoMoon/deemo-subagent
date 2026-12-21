import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isTimerMs, MAX_TIMER_MS, type TimeoutSettings } from "./timeouts.ts";

/**
 * 用户配置包含模型、思考档、任务并发限制和时限。
 *
 * 角色集合是代码里固定的，配置文件不能新增角色、不能改工具、不能改提示词。
 * 配置放 `$PI_CODING_AGENT_DIR/subagent.json`（默认 `~/.pi/agent/subagent.json`），
 * 不和扩展代码一起部署，避免被同步脚本覆盖。
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SubagentThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is SubagentThinkingLevel {
	return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

type ModelRef = { ref: string; provider: string; modelId: string };
export type RoleSelection = { model?: ModelRef; thinkingLevel?: SubagentThinkingLevel };
export type TaskDefaults = Required<RoleSelection>;
export type Limits = { maxTasks: number; maxConcurrency: number };
export type SubagentConfig = { defaults?: TaskDefaults; roles: Record<string, RoleSelection>; limits: Limits; timeouts?: TimeoutSettings };
type ConfigSnapshot = { config: SubagentConfig; text: string | undefined };
export const SETUP_REQUIRED = "Configure subagent defaults with /subagent-set, or set defaults.model and defaults.thinkingLevel in subagent.json.";

export const DEFAULT_LIMITS: Limits = { maxTasks: 6, maxConcurrency: 3 };

const TOP_KEYS = new Set(["defaults", "roles", "limits", "timeouts"]);
const ENTRY_KEYS = new Set(["model", "thinkingLevel"]);
const LIMIT_KEYS = new Set(["maxTasks", "maxConcurrency"]);

/** 配置错误：消息里总带文件路径和具体位置，调用方原样展示即可。 */
export class ConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(source: string, where: string, detail: string): never {
	throw new ConfigError(`${source}${where ? `: ${where}` : ""}: ${detail}`);
}

function parseSelection(entry: unknown, source: string, where: string): RoleSelection {
	if (!isRecord(entry)) fail(source, where, 'expected an object with "model" or "thinkingLevel"');
	for (const key of Object.keys(entry)) {
		if (!ENTRY_KEYS.has(key)) fail(source, `${where}.${key}`, `unknown key (allowed: ${[...ENTRY_KEYS].join(", ")})`);
	}
	const selection: RoleSelection = {};
	if (entry.model !== undefined) {
		if (typeof entry.model !== "string") fail(source, `${where}.model`, 'expected a string like "provider/model-id"');
		const model = parseModelRef(entry.model);
		if (model === undefined) fail(source, `${where}.model`, `expected "provider/model-id", got ${JSON.stringify(entry.model)}`);
		selection.model = model;
	}
	if (entry.thinkingLevel !== undefined) {
		if (!isThinkingLevel(entry.thinkingLevel)) {
			fail(source, `${where}.thinkingLevel`, `expected one of ${THINKING_LEVELS.join(", ")}`);
		}
		selection.thinkingLevel = entry.thinkingLevel;
	}
	return selection;
}

/** 解析并严格校验配置文本。任何不认识的键、角色或格式都直接失败，不静默忽略。 */
export function parseSubagentConfig(text: string, knownRoles: readonly string[], source: string): SubagentConfig {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		fail(source, "", `invalid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
	if (!isRecord(raw)) fail(source, "", "expected a JSON object");
	for (const key of Object.keys(raw)) {
		if (!TOP_KEYS.has(key)) fail(source, key, `unknown key (allowed: ${[...TOP_KEYS].join(", ")})`);
	}
	let defaults: TaskDefaults | undefined;
	if (raw.defaults !== undefined) {
		const { model, thinkingLevel } = parseSelection(raw.defaults, source, "defaults");
		if (!model) fail(source, "defaults.model", 'required (expected "provider/model-id")');
		if (!thinkingLevel) fail(source, "defaults.thinkingLevel", "required");
		defaults = { model, thinkingLevel };
	}
	const rolesRaw = raw.roles;
	const roles: Record<string, RoleSelection> = {};
	const limits: Limits = { ...DEFAULT_LIMITS };
	const limitsRaw = raw.limits;
	if (limitsRaw !== undefined) {
		if (!isRecord(limitsRaw)) fail(source, "limits", "expected an object");
		for (const key of Object.keys(limitsRaw)) {
			if (!LIMIT_KEYS.has(key)) fail(source, `limits.${key}`, `unknown key (allowed: ${[...LIMIT_KEYS].join(", ")})`);
		}
		for (const key of ["maxTasks", "maxConcurrency"] as const) {
			const value = limitsRaw[key];
			if (value === undefined) continue;
			if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
				fail(source, `limits.${key}`, "expected a positive integer");
			}
			limits[key] = value;
		}
		if (limits.maxConcurrency > limits.maxTasks) {
			fail(source, "limits.maxConcurrency", "must not exceed limits.maxTasks");
		}
	}
	const config: SubagentConfig = { ...(defaults ? { defaults } : {}), roles, limits };
	if (raw.timeouts !== undefined) {
		if (!isRecord(raw.timeouts)) fail(source, "timeouts", "expected an object");
		const timeouts: TimeoutSettings = {};
		for (const [key, value] of Object.entries(raw.timeouts)) {
			if (key !== "idleMs" && key !== "maxRunMs") fail(source, `timeouts.${key}`, "unknown key (allowed: idleMs, maxRunMs)");
			if (!isTimerMs(value)) fail(source, `timeouts.${key}`, `expected an integer from 1 to ${MAX_TIMER_MS} milliseconds`);
			timeouts[key] = value;
		}
		config.timeouts = timeouts;
	}
	if (rolesRaw === undefined) return config;
	if (!isRecord(rolesRaw)) fail(source, "roles", "expected an object");
	for (const [role, entry] of Object.entries(rolesRaw)) {
		const where = `roles.${role}`;
		if (!knownRoles.includes(role)) fail(source, where, `unknown role (built-in roles: ${knownRoles.join(", ")})`);
		const selection = parseSelection(entry, source, where);
		if (selection.model === undefined && selection.thinkingLevel === undefined) {
			fail(source, where, 'expected at least one of "model" or "thinkingLevel"');
		}
		roles[role] = selection;
	}
	return config;
}

function readConfigText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		fail(path, "", `cannot read (${error instanceof Error ? error.message : String(error)})`);
	}
}

export function readConfigSnapshot(path: string, knownRoles: readonly string[]): ConfigSnapshot {
	const text = readConfigText(path);
	return { text, config: parseSubagentConfig(text ?? "{}", knownRoles, path) };
}

export function loadSubagentConfig(path: string, knownRoles: readonly string[]): SubagentConfig {
	return readConfigSnapshot(path, knownRoles).config;
}

export function saveSubagentConfig(path: string, config: SubagentConfig & { defaults: TaskDefaults }, previousText: string | undefined) {
	const serialize = ({ model, thinkingLevel }: RoleSelection) => ({ model: model?.ref, thinkingLevel });
	const text = JSON.stringify({
		defaults: serialize(config.defaults),
		roles: Object.fromEntries(Object.entries(config.roles).map(([role, selection]) => [role, serialize(selection)])),
		limits: config.limits,
		timeouts: config.timeouts,
	}, null, 2) + "\n";
	const tmp = mkdtempSync(join(dirname(path), ".subagent-config-"));
	try {
		const draft = join(tmp, "subagent.json");
		writeFileSync(draft, text, { mode: 0o600 });
		if (readConfigText(path) !== previousText) fail(path, "", "changed since the editor was opened; reopen /subagent-set.");
		renameSync(draft, path);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

export function parseModelRef(value: unknown): ModelRef | undefined {
	if (typeof value !== "string") return undefined;
	const ref = value.trim();
	const slash = ref.indexOf("/");
	if (slash <= 0 || slash === ref.length - 1) return undefined;
	return { ref, provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/** 两个字段分别回退。 */
export function resolveChoice(override: RoleSelection, selection: RoleSelection | undefined, defaults: TaskDefaults) {
	return {
		modelRef: override.model ?? selection?.model ?? defaults.model,
		thinkingLevel: override.thinkingLevel ?? selection?.thinkingLevel ?? defaults.thinkingLevel,
	};
}
