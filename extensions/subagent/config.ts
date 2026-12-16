import { readFileSync } from "node:fs";

/**
 * 用户配置包含角色模型/思考档和任务并发限制。
 *
 * 角色集合是代码里固定的，配置文件不能新增角色、不能改工具、不能改提示词。
 * 配置放 `$PI_CODING_AGENT_DIR/subagent.json`（默认 `~/.pi/agent/subagent.json`），
 * 不和扩展代码一起部署，避免被同步脚本覆盖。
 */

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type SubagentThinkingLevel = (typeof THINKING_LEVELS)[number];

export type RoleSelection = { model?: string; thinkingLevel?: SubagentThinkingLevel };
export type Limits = { maxTasks: number; maxConcurrency: number };
export type SubagentConfig = { roles: Record<string, RoleSelection>; limits: Limits };

export const DEFAULT_LIMITS: Limits = { maxTasks: 6, maxConcurrency: 3 };

const TOP_KEYS = new Set(["roles", "limits"]);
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

/** 解析并严格校验配置文本。任何不认识的键、角色或格式都直接失败，不静默忽略。 */
export function parseSubagentConfig(text: string, knownRoles: readonly string[], source: string): SubagentConfig {
	if (text.trim() === "") return { roles: {}, limits: { ...DEFAULT_LIMITS } };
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
	if (rolesRaw === undefined) return { roles, limits };
	if (!isRecord(rolesRaw)) fail(source, "roles", "expected an object");
	for (const [role, entry] of Object.entries(rolesRaw)) {
		const where = `roles.${role}`;
		if (!knownRoles.includes(role)) fail(source, where, `unknown role (built-in roles: ${knownRoles.join(", ")})`);
		if (!isRecord(entry)) fail(source, where, 'expected an object with "model" or "thinkingLevel"');
		for (const key of Object.keys(entry)) {
			if (!ENTRY_KEYS.has(key)) fail(source, `${where}.${key}`, `unknown key (allowed: ${[...ENTRY_KEYS].join(", ")})`);
		}
		const selection: RoleSelection = {};
		if (entry.model !== undefined) {
			if (typeof entry.model !== "string") fail(source, `${where}.model`, 'expected a string like "provider/model-id"');
			const ref = entry.model.trim();
			const slash = ref.indexOf("/");
			if (slash <= 0 || slash === ref.length - 1) {
				fail(source, `${where}.model`, `expected "provider/model-id", got ${JSON.stringify(entry.model)}`);
			}
			selection.model = ref;
		}
		if (entry.thinkingLevel !== undefined) {
			if (typeof entry.thinkingLevel !== "string" || !(THINKING_LEVELS as readonly string[]).includes(entry.thinkingLevel)) {
				fail(source, `${where}.thinkingLevel`, `expected one of ${THINKING_LEVELS.join(", ")}`);
			}
			selection.thinkingLevel = entry.thinkingLevel as SubagentThinkingLevel;
		}
		if (selection.model === undefined && selection.thinkingLevel === undefined) {
			fail(source, where, 'expected at least one of "model" or "thinkingLevel"');
		}
		roles[role] = selection;
	}
	return { roles, limits };
}

/** 读取配置文件；文件不存在等价于"全部继承主 Pi"和默认并发限制，不是错误。 */
export function loadSubagentConfig(path: string, knownRoles: readonly string[]): SubagentConfig {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { roles: {}, limits: { ...DEFAULT_LIMITS } };
		fail(path, "", `cannot read (${error instanceof Error ? error.message : String(error)})`);
	}
	return parseSubagentConfig(text, knownRoles, path);
}

export function splitModelRef(ref: string): { provider: string; modelId: string } {
	const slash = ref.indexOf("/");
	return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

/**
 * 决定这次调用用什么模型、什么思考档。
 *
 * - 没配置：完全继承主 Pi（模型 + 档位）。
 * - 配置了模型：没写档位就不传父档位，由子 Pi 按所选模型决定默认值，
 *   避免把上一个模型的 `high` 强行传给不支持的模型。
 * - 只配了档位：模型仍继承主 Pi，只改档位。
 */
export function resolveChoice(
	selection: RoleSelection | undefined,
	parentThinking: string | undefined,
): { modelRef?: string; thinkingLevel?: string } {
	if (!selection) return { thinkingLevel: parentThinking };
	if (selection.model) {
		return selection.thinkingLevel === undefined
			? { modelRef: selection.model }
			: { modelRef: selection.model, thinkingLevel: selection.thinkingLevel };
	}
	return { thinkingLevel: selection.thinkingLevel ?? parentThinking };
}
