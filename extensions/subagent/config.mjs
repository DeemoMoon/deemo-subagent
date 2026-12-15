/**
 * User-level scheduling, budget, model and Role Profile configuration for the
 * Subagent Supervisor.
 *
 * Configuration lives under the Pi agent directory (not in the project
 * workspace). Defaults are product semantics: 4 running Executors per
 * workspace, 8 per Supervisor, delegation depth 1 (explicitly at most 2),
 * inherited parent model unless a Role Profile or task narrows it within the
 * allowed/budget bounds, and configurable default timeout/summary/budget.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_SCHEDULING = Object.freeze({
	maxRunningPerWorkspace: 4,
	maxRunningPerSupervisor: 8,
	maxDelegationDepth: 1,
});
export const HARD_MAX_DELEGATION_DEPTH = 2;
export const DEFAULT_RUN_TIMEOUT_MS = 90_000;
export const DEFAULT_SUMMARY_MAX_CHARS = 50_000;
export const DEFAULT_RETENTION_DAYS = 14;
export const DEFAULT_RETENTION_MS = DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeConfig(target, source) {
	if (!isPlainObject(source)) return target;
	for (const [key, value] of Object.entries(source)) {
		if (isPlainObject(value) && isPlainObject(target[key])) {
			mergeConfig(target[key], value);
		} else if (Array.isArray(value)) {
			target[key] = value.map((item) => (isPlainObject(item) ? { ...item } : item));
		} else if (isPlainObject(value)) {
			target[key] = mergeConfig({}, value);
		} else {
			target[key] = value;
		}
	}
	return target;
}

function configFilePathCandidates(agentDir) {
	return [
		path.join(agentDir, "subagent", "config.json"),
		path.join(agentDir, "subagent", "settings.json"),
		path.join(agentDir, "subagent", "scheduling.json"),
		path.join(agentDir, "subagent", "scheduler.json"),
		path.join(agentDir, "subagent", "budgets.json"),
		path.join(agentDir, "subagent", "policy.json"),
		path.join(agentDir, "subagent", "policies.json"),
		path.join(agentDir, "subagent", "roles.json"),
		path.join(agentDir, "subagent.json"),
		path.join(agentDir, "subagent-config.json"),
	].map((item) => path.resolve(item));
}

function firstPositiveNumber(...values) {
	for (const value of values) {
		if (value === undefined || value === null || value === "") continue;
		const number = Number(value);
		if (Number.isFinite(number) && number > 0) return Math.floor(number);
	}
	return undefined;
}

function firstNonNegativeNumber(...values) {
	for (const value of values) {
		if (value === undefined || value === null || value === "") continue;
		const number = Number(value);
		if (Number.isFinite(number) && number >= 0) return number;
	}
	return undefined;
}

function firstString(...values) {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function booleanValue(value) {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (["true", "yes", "on", "allow", "allowed"].includes(normalized)) return true;
		if (["false", "no", "off", "deny", "disallowed"].includes(normalized)) return false;
	}
	return undefined;
}

function listValue(value) {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) {
		return value
			.map((item) => {
				if (typeof item === "string") return item.trim();
				if (isPlainObject(item)) {
					const id = item.id ?? item.name ?? item.model ?? item.requirement;
					return typeof id === "string" ? id.trim() : item;
				}
				return item;
			})
			.filter((item) => item !== undefined && item !== null && item !== "");
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (!trimmed) return [];
		if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
			try {
				const parsed = JSON.parse(trimmed.replace(/'/g, '"'));
				if (Array.isArray(parsed)) return listValue(parsed);
			} catch {
				/* fall through to comma splitting */
			}
		}
		return trimmed
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return [value];
}

function stripQuotes(text) {
	const trimmed = text.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function parseFrontmatterScalar(rawValue) {
	const value = rawValue.trim();
	if (!value) return "";
	const lower = value.toLowerCase();
	if (lower === "true") return true;
	if (lower === "false") return false;
	if (value.startsWith("[") && value.endsWith("]")) {
		const inner = value.slice(1, -1).trim();
		if (!inner) return [];
		return inner
			.split(",")
			.map((item) => stripQuotes(item))
			.filter(Boolean);
	}
	if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
	return stripQuotes(value);
}

function parseAgentMarkdownRole(filePath) {
	let content;
	try {
		content = fs.readFileSync(filePath, "utf-8");
	} catch {
		return undefined;
	}
	const match = content.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/);
	if (!match) return undefined;
	const frontmatter = {};
	let currentKey;
	for (const rawLine of match[1].split(/\r?\n/)) {
		if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
		const listItem = rawLine.match(/^\s*-\s+(.+)$/);
		if (listItem && currentKey) {
			if (!Array.isArray(frontmatter[currentKey])) frontmatter[currentKey] = [];
			frontmatter[currentKey].push(stripQuotes(listItem[1]));
			continue;
		}
		const keyMatch = rawLine.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
		if (!keyMatch) continue;
		currentKey = keyMatch[1];
		frontmatter[currentKey] = parseFrontmatterScalar(keyMatch[2]);
	}
	const body = content.slice(match[0].length).trim();
	const name =
		typeof frontmatter.name === "string" && frontmatter.name.trim()
			? frontmatter.name.trim()
			: path.basename(filePath, ".md");
	const description =
		typeof frontmatter.description === "string" ? frontmatter.description.trim() : `Role Profile ${name}`;

	const role = {
		name,
		description,
		source: "user",
		filePath,
		...(body ? { systemPrompt: body } : {}),
		...(frontmatter.bundle !== undefined ? { bundle: frontmatter.bundle } : {}),
		...(frontmatter.bundles !== undefined ? { bundles: listValue(frontmatter.bundles) } : {}),
		...(frontmatter.tools !== undefined ? { tools: listValue(frontmatter.tools) } : {}),
		...(frontmatter.allowedTools !== undefined ? { allowedTools: listValue(frontmatter.allowedTools) } : {}),
	};
	const defaultModel = frontmatter.defaultModel ?? frontmatter.model;
	if (typeof defaultModel === "string" && defaultModel.trim()) role.defaultModel = defaultModel.trim();
	const allowedModels = frontmatter.allowedModels ?? frontmatter.models ?? frontmatter.modelAllowlist;
	if (allowedModels !== undefined) role.allowedModels = listValue(allowedModels);
	const depth = firstPositiveNumber(
		frontmatter.maxDelegationDepth,
		frontmatter.maxDepth,
		frontmatter.delegationDepth,
	);
	if (depth !== undefined) role.maxDelegationDepth = depth;
	const allowSubagent = booleanValue(
		frontmatter.allowSubagent ?? frontmatter.allowsSubagent ?? frontmatter.canDelegate,
	);
	if (allowSubagent !== undefined) role.allowSubagent = allowSubagent;
	if (frontmatter.allowedSubagents !== undefined) role.allowedSubagents = listValue(frontmatter.allowedSubagents);
	if (frontmatter.delegatesTo !== undefined) role.allowedSubagents = listValue(frontmatter.delegatesTo);
	const allowApply = booleanValue(frontmatter.allowSubagentApply ?? frontmatter.canApply);
	if (allowApply !== undefined) role.allowSubagentApply = allowApply;
	if (frontmatter.capabilities !== undefined) role.capabilities = listValue(frontmatter.capabilities);
	if (typeof frontmatter.workspaceStrategy === "string") role.workspaceStrategy = frontmatter.workspaceStrategy;
	return role;
}

function discoverAgentMarkdownRoles(agentDir) {
	const dir = path.join(agentDir, "agents");
	if (!fs.existsSync(dir)) return {};
	let entries = [];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return {};
	}
	const roles = {};
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const role = parseAgentMarkdownRole(path.join(dir, entry.name));
		if (role?.name) roles[role.name] = role;
	}
	return roles;
}

function normalizeRawRoles(raw) {
	const roles = {};
	const source = raw.roles ?? raw.roleProfiles ?? raw.role_profiles ?? raw.defaults?.roles;
	if (Array.isArray(source)) {
		for (const item of source) {
			if (!isPlainObject(item)) continue;
			const name = firstString(item.name, item.id);
			if (name) roles[name] = { ...item, name };
		}
		return roles;
	}
	if (isPlainObject(source)) {
		for (const [name, item] of Object.entries(source)) {
			if (!isPlainObject(item)) continue;
			roles[name] = { ...item, name: firstString(item.name, item.id) ?? name };
		}
	}
	return roles;
}

export function normalizeModelRef(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value === "object") {
		const provider = firstString(value.provider, value.providerId, value.provider_id);
		const id = firstString(value.id, value.model, value.modelId, value.model_id);
		if (provider && id) return { provider, id };
		if (id) return { id };
		if (provider) return { provider };
		return undefined;
	}
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	const slash = trimmed.indexOf("/");
	if (slash > 0 && slash < trimmed.length - 1) {
		return { provider: trimmed.slice(0, slash), id: trimmed.slice(slash + 1) };
	}
	const colon = trimmed.indexOf(":");
	if (colon > 0 && colon < trimmed.length - 1) {
		return { provider: trimmed.slice(0, colon), id: trimmed.slice(colon + 1) };
	}
	return { id: trimmed };
}

export function formatModelRef(model) {
	const ref = normalizeModelRef(model);
	if (!ref) return undefined;
	if (ref.provider && ref.id) return `${ref.provider}/${ref.id}`;
	return ref.id ?? ref.provider;
}

export function normalizeModelSelectorList(value) {
	if (value === undefined || value === null) return [];
	const rawList = Array.isArray(value)
		? value
		: typeof value === "string"
			? listValue(value)
			: [value];
	const result = [];
	for (const item of rawList) {
		if (typeof item === "string") {
			const trimmed = item.trim();
			if (trimmed) result.push(trimmed);
		} else if (isPlainObject(item)) {
			result.push(item);
		}
	}
	return result;
}

function modelSelectorMatches(model, selector) {
	const target = normalizeModelRef(model);
	const candidate = normalizeModelRef(selector);
	if (!target || !candidate) return false;
	if (candidate.provider && candidate.id) {
		const providerMatch = candidate.provider === "*" || candidate.provider === target.provider;
		const idMatch = candidate.id === "*" || candidate.id === target.id;
		return providerMatch && idMatch;
	}
	if (candidate.id) {
		return candidate.id === "*" || candidate.id === target.id;
	}
	if (candidate.provider) {
		return candidate.provider === "*" || candidate.provider === target.provider;
	}
	return false;
}

export function modelAllowedByList(model, allowedList) {
	const selectors = normalizeModelSelectorList(allowedList);
	if (selectors.length === 0) return true;
	return selectors.some((selector) => modelSelectorMatches(model, selector));
}

function extractModelCost(rawModel) {
	if (!isPlainObject(rawModel)) return { known: false, score: undefined };
	const rawCost = rawModel.cost;
	if (rawCost === undefined || rawCost === null) return { known: false, score: undefined };
	if (typeof rawCost === "number" && Number.isFinite(rawCost)) {
		return { known: true, score: rawCost, input: rawCost, output: 0 };
	}
	if (typeof rawCost === "string") {
		const parsed = Number(rawCost);
		if (Number.isFinite(parsed)) return { known: true, score: parsed, input: parsed, output: 0 };
		return { known: false, score: undefined };
	}
	if (isPlainObject(rawCost)) {
		const input = Number(rawCost.input ?? rawCost.inputCost ?? rawCost.prompt ?? rawCost.input_price ?? 0);
		const output = Number(rawCost.output ?? rawCost.outputCost ?? rawCost.completion ?? rawCost.output_price ?? 0);
		if (Number.isFinite(input) || Number.isFinite(output)) {
			const safeInput = Number.isFinite(input) ? input : 0;
			const safeOutput = Number.isFinite(output) ? output : 0;
			return { known: true, score: safeInput + safeOutput, input: safeInput, output: safeOutput };
		}
	}
	return { known: false, score: undefined };
}

function registerModelEntries(registry, providerFromKey, rawModels) {
	const entries = [];
	if (Array.isArray(rawModels)) {
		for (const rawModel of rawModels) {
			if (!isPlainObject(rawModel)) continue;
			const id = firstString(rawModel.id, rawModel.model, rawModel.name);
			const provider = firstString(rawModel.provider, rawModel.providerId, providerFromKey);
			if (!id) continue;
			entries.push({ provider, id, raw: rawModel });
		}
	} else if (isPlainObject(rawModels)) {
		for (const [key, rawModel] of Object.entries(rawModels)) {
			if (!isPlainObject(rawModel)) continue;
			const id = firstString(rawModel.id, rawModel.model) ?? key;
			const provider = firstString(rawModel.provider, rawModel.providerId, providerFromKey);
			if (!id) continue;
			entries.push({ provider, id, raw: rawModel });
		}
	}
	for (const { provider, id, raw } of entries) {
		if (!provider) continue;
		const cost = extractModelCost(raw);
		const entry = {
			provider,
			id,
			key: `${provider}/${id}`,
			cost,
			raw,
		};
		registry.models.push(entry);
		registry.byKey.set(entry.key, entry);
		registry.byKeyLower.set(entry.key.toLowerCase(), entry);
	}
}

function parseModelsDocument(raw, registry) {
	if (!isPlainObject(raw)) return;
	if (isPlainObject(raw.providers)) {
		for (const [providerId, providerConfig] of Object.entries(raw.providers)) {
			if (!isPlainObject(providerConfig)) continue;
			const provider = firstString(providerConfig.id, providerConfig.provider, providerId) ?? providerId;
			const rawModels =
				providerConfig.models ??
				providerConfig.modelList ??
				(providerConfig.id || providerConfig.baseUrl ? undefined : providerConfig);
			if (rawModels !== undefined) registerModelEntries(registry, provider, rawModels);
		}
	}
	if (raw.models !== undefined) {
		registerModelEntries(registry, undefined, raw.models);
	}
}

export function loadModelRegistry(agentDir) {
	const registry = {
		configured: false,
		models: [],
		byKey: new Map(),
		byKeyLower: new Map(),
		errors: [],
		find(ref) {
			const normalized = normalizeModelRef(ref);
			if (!normalized?.id) return undefined;
			if (normalized.provider) {
				const key = `${normalized.provider}/${normalized.id}`;
				return registry.byKey.get(key) ?? registry.byKeyLower.get(key.toLowerCase());
			}
			return registry.models.find((entry) => entry.id === normalized.id);
		},
	};
	const candidates = [path.join(agentDir, "models.json")];
	const modelsDir = path.join(agentDir, "models");
	if (fs.existsSync(modelsDir)) {
		try {
			for (const entry of fs.readdirSync(modelsDir)) {
				if (entry.endsWith(".json")) candidates.push(path.join(modelsDir, entry));
			}
		} catch {
			/* ignore unreadable models directory */
		}
	}
	let sawFile = false;
	for (const candidate of candidates) {
		if (!fs.existsSync(candidate)) continue;
		try {
			if (!fs.statSync(candidate).isFile()) continue;
		} catch {
			continue;
		}
		sawFile = true;
		try {
			const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8"));
			parseModelsDocument(parsed, registry);
		} catch (error) {
			registry.errors.push({
				path: candidate,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	registry.configured = sawFile && (registry.models.length > 0 || registry.errors.length === 0);
	return registry;
}

export function loadSubagentConfig({ agentDir }) {
	const merged = {};
	const sources = [];
	const errors = [];
	if (agentDir) {
		for (const configPath of configFilePathCandidates(agentDir)) {
			if (!fs.existsSync(configPath)) continue;
			try {
				if (!fs.statSync(configPath).isFile()) continue;
			} catch {
				continue;
			}
			try {
				const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
				let document = isPlainObject(parsed?.subagent) ? { ...parsed, ...parsed.subagent } : parsed;
				if (
					path.basename(configPath) === "roles.json" &&
					isPlainObject(document) &&
					document.roles === undefined &&
					document.roleProfiles === undefined
				) {
					document = { roles: document };
				}
				mergeConfig(merged, document);
				sources.push(configPath);
			} catch (error) {
				errors.push({ path: configPath, error: error instanceof Error ? error.message : String(error) });
			}
		}
	}
	const raw = merged;
	const schedulingRaw =
		raw.scheduling ?? raw.scheduler ?? raw.schedule ?? raw.concurrency ?? raw.limits ?? {};
	const defaultsRaw = raw.defaults ?? raw.defaultRun ?? {};
	const limitsRaw = raw.limits ?? {};
	const timeoutsRaw = raw.timeouts ?? raw.timeout ?? {};
	const budgetDocument =
		raw.budget ?? raw.budgets ?? defaultsRaw.budget ?? budgetsFromTopLevel(raw, limitsRaw, defaultsRaw);
	const budgetRaw = isPlainObject(budgetDocument)
		? budgetDocument
		: typeof budgetDocument === "number"
			? { maxCost: budgetDocument }
			: {};
	const modelPolicyRaw = raw.models ?? raw.modelPolicy ?? raw.model ?? {};

	const maxRunningPerWorkspace =
		firstPositiveNumber(
			schedulingRaw.maxRunningPerWorkspace,
			schedulingRaw.maxPerWorkspace,
			schedulingRaw.perWorkspace,
			schedulingRaw.perWorkspaceLimit,
			schedulingRaw.workspaceLimit,
			schedulingRaw.workspaceMax,
			schedulingRaw.workspaceMaxRunning,
			schedulingRaw.workspaceConcurrency,
			schedulingRaw.maxConcurrentPerWorkspace,
			schedulingRaw.maxConcurrentRunsPerWorkspace,
			schedulingRaw.maxExecutorsPerWorkspace,
			schedulingRaw.workspaceMaxConcurrent,
			schedulingRaw.maxWorkspaceConcurrency,
			schedulingRaw.concurrentPerWorkspace,
			schedulingRaw.workspace,
			raw.maxRunningPerWorkspace,
			raw.maxWorkspaceConcurrency,
			raw.concurrentPerWorkspace,
			raw.workspace,
			raw.maxPerWorkspace,
			raw.perWorkspaceLimit,
			raw.workspaceLimit,
			raw.workspaceMax,
			raw.workspaceMaxRunning,
			raw.workspaceConcurrency,
			raw.maxConcurrentPerWorkspace,
			raw.maxExecutorsPerWorkspace,
			raw.concurrency?.perWorkspace,
			raw.concurrency?.workspace,
			limitsRaw.maxRunningPerWorkspace,
			limitsRaw.perWorkspace,
			limitsRaw.workspaceLimit,
			defaultsRaw.maxRunningPerWorkspace,
			defaultsRaw.maxPerWorkspace,
			defaultsRaw.workspaceConcurrency,
		) ?? DEFAULT_SCHEDULING.maxRunningPerWorkspace;
	const maxRunningPerSupervisor =
		firstPositiveNumber(
			schedulingRaw.maxRunningPerSupervisor,
			schedulingRaw.maxPerSupervisor,
			schedulingRaw.perSupervisor,
			schedulingRaw.perSupervisorLimit,
			schedulingRaw.supervisorLimit,
			schedulingRaw.supervisorMax,
			schedulingRaw.supervisorMaxRunning,
			schedulingRaw.supervisorConcurrency,
			schedulingRaw.maxConcurrentPerSupervisor,
			schedulingRaw.maxConcurrentRunsPerSupervisor,
			schedulingRaw.maxExecutorsPerSupervisor,
			schedulingRaw.maxExecutors,
			schedulingRaw.maxConcurrentExecutors,
			schedulingRaw.maxConcurrentRuns,
			schedulingRaw.maxConcurrent,
			schedulingRaw.supervisorMaxConcurrent,
			schedulingRaw.maxSupervisorConcurrency,
			schedulingRaw.concurrentPerSupervisor,
			schedulingRaw.supervisor,
			schedulingRaw.global,
			schedulingRaw.total,
			raw.maxRunningPerSupervisor,
			raw.maxSupervisorConcurrency,
			raw.maxConcurrentPerSupervisor,
			raw.concurrentPerSupervisor,
			raw.maxConcurrentRuns,
			raw.maxConcurrent,
			raw.supervisor,
			raw.global,
			raw.total,
			raw.maxPerSupervisor,
			raw.perSupervisorLimit,
			raw.supervisorLimit,
			raw.supervisorMax,
			raw.supervisorMaxRunning,
			raw.supervisorConcurrency,
			raw.maxConcurrentPerSupervisor,
			raw.maxExecutorsPerSupervisor,
			raw.maxConcurrentExecutors,
			raw.concurrency?.perSupervisor,
			raw.concurrency?.supervisor,
			raw.concurrency?.total,
			limitsRaw.maxRunningPerSupervisor,
			limitsRaw.perSupervisor,
			limitsRaw.supervisorLimit,
			defaultsRaw.maxRunningPerSupervisor,
			defaultsRaw.maxPerSupervisor,
			defaultsRaw.supervisorConcurrency,
		) ?? DEFAULT_SCHEDULING.maxRunningPerSupervisor;
	const configuredDepth = firstPositiveNumber(
		schedulingRaw.maxDelegationDepth,
		schedulingRaw.maxDepth,
		schedulingRaw.delegationDepth,
		raw.maxDelegationDepth,
		raw.maxDepth,
		raw.delegationDepth,
		raw.delegation?.maxDepth,
		raw.delegation?.maxDelegationDepth,
		raw.defaults?.maxDelegationDepth,
		raw.defaults?.maxDepth,
		limitsRaw.maxDelegationDepth,
		limitsRaw.maxDepth,
	);
	const maxDelegationDepth = Math.min(
		HARD_MAX_DELEGATION_DEPTH,
		Math.max(1, configuredDepth ?? DEFAULT_SCHEDULING.maxDelegationDepth),
	);

	const envTimeout = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	const configuredTimeout = firstNonNegativeNumber(
		defaultsRaw.timeoutMs,
		defaultsRaw.defaultTimeoutMs,
		defaultsRaw.runTimeoutMs,
		defaultsRaw.timeout,
		raw.defaultTimeoutMs,
		raw.timeoutMs,
		raw.runTimeoutMs,
		raw.defaultTimeout,
		raw.runTimeout,
		timeoutsRaw.runMs,
		timeoutsRaw.defaultMs,
		timeoutsRaw.run,
		timeoutsRaw.default,
		typeof raw.timeout === "number" ? raw.timeout : undefined,
		budgetRaw.timeoutMs,
		limitsRaw.timeoutMs,
	);
	const timeoutMs =
		configuredTimeout !== undefined && configuredTimeout > 0
			? configuredTimeout
			: Number.isFinite(envTimeout) && envTimeout > 0
				? envTimeout
				: DEFAULT_RUN_TIMEOUT_MS;
	const maxTimeoutMs = firstPositiveNumber(
		defaultsRaw.maxTimeoutMs,
		raw.maxTimeoutMs,
		timeoutsRaw.maxMs,
		timeoutsRaw.max,
		budgetRaw.maxTimeoutMs,
		limitsRaw.maxTimeoutMs,
	);
	const summaryMaxChars =
		firstPositiveNumber(
			defaultsRaw.summaryMaxChars,
			defaultsRaw.maxSummaryChars,
			defaultsRaw.maxSummaryLength,
			raw.summaryMaxChars,
			raw.maxSummaryChars,
			raw.maxSummaryLength,
			typeof raw.summary === "number" ? raw.summary : undefined,
			raw.summary?.maxChars,
			raw.summary?.maxLength,
			raw.summary?.limit,
			raw.summary?.chars,
			raw.resultSummaryMaxChars,
			raw.summaryChars,
			raw.summaryLimit,
			limitsRaw.summaryMaxChars,
			limitsRaw.maxSummaryChars,
			limitsRaw.maxSummaryLength,
			budgetRaw.summaryMaxChars,
		) ?? DEFAULT_SUMMARY_MAX_CHARS;

	const retentionRaw = isPlainObject(raw.retention) ? raw.retention : {};
	const envRetentionMsRaw = process.env.PI_SUBAGENT_RETENTION_MS;
	const envRetentionDaysRaw = process.env.PI_SUBAGENT_RETENTION_DAYS;
	const envRetentionMs =
		envRetentionMsRaw !== undefined && envRetentionMsRaw !== ""
			? firstNonNegativeNumber(envRetentionMsRaw)
			: undefined;
	const envRetentionDays =
		envRetentionDaysRaw !== undefined && envRetentionDaysRaw !== ""
			? firstNonNegativeNumber(envRetentionDaysRaw)
			: undefined;
	const configuredRetentionMs = firstNonNegativeNumber(
		retentionRaw.retentionMs,
		retentionRaw.ms,
		retentionRaw.durationMs,
		retentionRaw.detailRetentionMs,
		retentionRaw.logRetentionMs,
		raw.retentionMs,
		raw.logRetentionMs,
		raw.detailRetentionMs,
		defaultsRaw.retentionMs,
		defaultsRaw.logRetentionMs,
		limitsRaw.retentionMs,
		limitsRaw.logRetentionMs,
		budgetRaw.retentionMs,
	);
	const configuredRetentionDays = firstNonNegativeNumber(
		retentionRaw.retentionDays,
		retentionRaw.days,
		retentionRaw.defaultDays,
		retentionRaw.logRetentionDays,
		retentionRaw.detailRetentionDays,
		raw.retentionDays,
		raw.logRetentionDays,
		raw.defaultRetentionDays,
		raw.detailRetentionDays,
		defaultsRaw.retentionDays,
		defaultsRaw.logRetentionDays,
		defaultsRaw.defaultRetentionDays,
		limitsRaw.retentionDays,
		limitsRaw.logRetentionDays,
		budgetRaw.retentionDays,
	);
	const configuredMaxRetentionDays = firstPositiveNumber(
		retentionRaw.maxRetentionDays,
		retentionRaw.maxDays,
		raw.maxRetentionDays,
		raw.maxLogRetentionDays,
		defaultsRaw.maxRetentionDays,
		limitsRaw.maxRetentionDays,
	);
	let retentionMs;
	let retentionDays;
	if (envRetentionMs !== undefined) {
		retentionMs = envRetentionMs;
		retentionDays = envRetentionMs / (24 * 60 * 60 * 1000);
	} else if (envRetentionDays !== undefined) {
		retentionDays = envRetentionDays;
		retentionMs = envRetentionDays * 24 * 60 * 60 * 1000;
	} else if (configuredRetentionMs !== undefined) {
		retentionMs = configuredRetentionMs;
		retentionDays = configuredRetentionMs / (24 * 60 * 60 * 1000);
	} else if (configuredRetentionDays !== undefined) {
		retentionDays = configuredRetentionDays;
		retentionMs = configuredRetentionDays * 24 * 60 * 60 * 1000;
	} else {
		retentionDays = DEFAULT_RETENTION_DAYS;
		retentionMs = DEFAULT_RETENTION_MS;
	}
	const maxRetentionDays =
		configuredMaxRetentionDays !== undefined ? Math.max(1, configuredMaxRetentionDays) : undefined;

	const maxTokens = firstPositiveNumber(
		budgetRaw.maxTokens,
		budgetRaw.maxTotalTokens,
		budgetRaw.tokens,
		budgetRaw.tokenBudget,
		budgetRaw.maxTokensPerRun,
		budgetRaw.maxOutputTokens,
		budgetRaw.tokenLimit,
		raw.maxTokens,
		raw.maxTokensPerRun,
		raw.tokenBudget,
		raw.tokenLimit,
		raw.budgetTokens,
		raw.maxOutputTokens,
		limitsRaw.maxTokens,
		limitsRaw.tokenLimit,
		limitsRaw.maxTokensPerRun,
		defaultsRaw.maxTokens,
	);
	const maxCost = firstNonNegativeNumber(
		budgetRaw.maxCost,
		budgetRaw.maxModelCost,
		budgetRaw.modelCostLimit,
		budgetRaw.costLimit,
		budgetRaw.maxCostPerRun,
		budgetRaw.maxRunCost,
		budgetRaw.maxModelCostPerRun,
		budgetRaw.maxBudget,
		raw.maxBudget,
		raw.maxCost,
		raw.maxModelCost,
		raw.modelCostLimit,
		raw.costLimit,
		raw.maxCostPerRun,
		raw.maxRunCost,
		raw.maxModelCostPerRun,
		typeof modelPolicyRaw === "object" ? modelPolicyRaw.maxCost : undefined,
		limitsRaw.maxCost,
		limitsRaw.maxModelCost,
		limitsRaw.maxCostPerRun,
		defaultsRaw.maxCost,
		defaultsRaw.maxModelCost,
		defaultsRaw.maxCostPerRun,
	);
	const maxTurns = firstPositiveNumber(
		budgetRaw.maxTurns,
		budgetRaw.maxSteps,
		budgetRaw.maxModelCalls,
		budgetRaw.maxRequests,
		budgetRaw.maxToolCalls,
		raw.maxTurns,
		raw.maxSteps,
		raw.maxModelCalls,
		raw.maxToolCalls,
		limitsRaw.maxTurns,
		limitsRaw.maxSteps,
		defaultsRaw.maxTurns,
	);

	const globalAllowedModels = normalizeModelSelectorList(
		(isPlainObject(modelPolicyRaw) ? modelPolicyRaw.allowedModels : undefined) ??
			(isPlainObject(modelPolicyRaw) ? modelPolicyRaw.allowed : undefined) ??
			(isPlainObject(modelPolicyRaw) ? modelPolicyRaw.allow : undefined) ??
			(typeof modelPolicyRaw === "object" && !Array.isArray(modelPolicyRaw) ? undefined : modelPolicyRaw) ??
			raw.allowedModels ??
			raw.modelAllowlist ??
			defaultsRaw.allowedModels,
	);
	const defaultModel = firstString(
		isPlainObject(modelPolicyRaw) ? modelPolicyRaw.defaultModel : undefined,
		isPlainObject(modelPolicyRaw) ? modelPolicyRaw.default : undefined,
		typeof modelPolicyRaw === "string" ? modelPolicyRaw : undefined,
		typeof raw.model === "string" ? raw.model : undefined,
		raw.defaultModel,
		defaultsRaw.defaultModel,
		defaultsRaw.model,
	);
	const markdownRoles = discoverAgentMarkdownRoles(agentDir);
	const configRoles = normalizeRawRoles(raw);
	const roles = { ...markdownRoles };
	for (const [name, role] of Object.entries(configRoles)) {
		roles[name] = roles[name] ? { ...roles[name], ...role } : role;
	}

	return {
		scheduling: {
			maxRunningPerWorkspace,
			maxRunningPerSupervisor,
			maxDelegationDepth,
		},
		defaults: {
			timeoutMs,
			maxTimeoutMs,
			summaryMaxChars,
		},
		budget: {
			maxTokens,
			maxCost,
			maxTurns,
		},
		models: {
			allowedModels: globalAllowedModels,
			defaultModel,
			maxCost,
		},
		retention: {
			policy: `${retentionDays}-day`,
			retentionDays,
			days: retentionDays,
			retentionMs,
			defaultRetentionDays: DEFAULT_RETENTION_DAYS,
			defaultRetentionMs: DEFAULT_RETENTION_MS,
			...(maxRetentionDays !== undefined ? { maxRetentionDays, maxDays: maxRetentionDays } : {}),
		},
		roles,
		sources,
		errors,
	};
}

function budgetsFromTopLevel(raw, limitsRaw, defaultsRaw) {
	const out = {};
	const copyKey = (target, source, names) => {
		for (const name of names) {
			if (source?.[name] !== undefined && target[name] === undefined) target[name] = source[name];
		}
	};
	copyKey(out, raw, [
		"maxTokens",
		"maxTokensPerRun",
		"tokenBudget",
		"maxCost",
		"maxModelCost",
		"modelCostLimit",
		"costLimit",
		"maxTurns",
		"maxSteps",
		"maxModelCalls",
		"summaryMaxChars",
		"timeoutMs",
		"maxTimeoutMs",
	]);
	copyKey(out, limitsRaw, [
		"maxTokens",
		"maxCost",
		"maxModelCost",
		"maxTurns",
		"summaryMaxChars",
		"timeoutMs",
		"maxTimeoutMs",
	]);
	copyKey(out, defaultsRaw, [
		"maxTokens",
		"maxCost",
		"maxModelCost",
		"maxTurns",
		"summaryMaxChars",
		"timeoutMs",
		"maxTimeoutMs",
	]);
	return out;
}

export function normalizeRolePolicy(raw, base = {}) {
	const role = { ...base, ...(isPlainObject(raw) ? raw : {}) };
	role.name = firstString(role.name, base.name);
	if (!role.description && base.description) role.description = base.description;
	if (!role.systemPrompt && base.systemPrompt) role.systemPrompt = base.systemPrompt;
	const rawDefaultModel =
		raw?.defaultModel ?? raw?.default_model ?? (raw?.model !== undefined ? raw.model : base.defaultModel);
	if (rawDefaultModel !== undefined) role.defaultModel = rawDefaultModel;
	const rawAllowedModels =
		raw?.allowedModels ??
		raw?.allowed_models ??
		raw?.models ??
		raw?.allowedModel ??
		raw?.modelAllowlist ??
		base.allowedModels;
	if (rawAllowedModels !== undefined) role.allowedModels = normalizeModelSelectorList(rawAllowedModels);
	else if (base.allowedModels) role.allowedModels = [...base.allowedModels];
	const rawAllowedSubagents =
		raw?.allowedSubagents ??
		raw?.allowed_subagents ??
		raw?.delegatesTo ??
		raw?.delegates_to ??
		base.allowedSubagents;
	if (rawAllowedSubagents !== undefined) role.allowedSubagents = listValue(rawAllowedSubagents);
	const explicitAllowSubagent =
		booleanValue(raw?.allowSubagent) ??
		booleanValue(raw?.allowsSubagent) ??
		booleanValue(raw?.canDelegate) ??
		booleanValue(raw?.allowDelegation);
	if (explicitAllowSubagent !== undefined) role.allowSubagent = explicitAllowSubagent;
	else if (role.allowedSubagents?.length) role.allowSubagent = true;
	else role.allowSubagent = Boolean(base.allowSubagent);
	const boolApply =
		booleanValue(raw?.allowSubagentApply) ??
		booleanValue(raw?.allowApply) ??
		booleanValue(base.allowSubagentApply);
	role.allowSubagentApply = Boolean(boolApply);
	const explicitDepth = firstPositiveNumber(
		raw?.maxDelegationDepth,
		raw?.max_depth,
		raw?.delegationMaxDepth,
		raw?.maxDelegation,
		raw?.maxDepth,
		raw?.delegationDepth,
	);
	const depth =
		explicitDepth ??
		base.maxDelegationDepth ??
		(explicitAllowSubagent === true || role.allowedSubagents?.length
			? HARD_MAX_DELEGATION_DEPTH
			: undefined);
	if (depth !== undefined) role.maxDelegationDepth = Math.min(HARD_MAX_DELEGATION_DEPTH, depth);
	const bundleField = raw?.bundle;
	if (typeof bundleField === "string" && bundleField.trim()) role.bundle = bundleField.trim();
	const bundlesField = raw?.bundles;
	if (bundlesField !== undefined) {
		const bundles = listValue(bundlesField);
		if (bundles.length > 0) role.bundles = bundles;
	}
	if (Array.isArray(raw?.capabilities) || typeof raw?.capabilities === "string") {
		const capabilities = listValue(raw.capabilities);
		if (capabilities.length > 0) role.capabilities = capabilities;
	}
	if (typeof raw?.workspaceStrategy === "string" && raw.workspaceStrategy.trim()) {
		role.workspaceStrategy = raw.workspaceStrategy.trim();
	}
	if (Array.isArray(raw?.tools) || typeof raw?.tools === "string") {
		role.tools = listValue(raw.tools);
	}
	if (Array.isArray(raw?.allowedTools) || typeof raw?.allowedTools === "string") {
		role.allowedTools = listValue(raw.allowedTools);
	}
	if (!Array.isArray(role.capabilities)) {
		role.capabilities = [...(base.capabilities ?? (role.bundle ? [role.bundle] : []))];
	}
	if (!role.bundle) role.bundle = role.bundles?.[0] ?? base.bundle;
	if (!role.bundles) role.bundles = role.bundle ? [role.bundle] : base.bundles;
	if (!role.workspaceStrategy) role.workspaceStrategy = base.workspaceStrategy ?? "read-only";
	if (!role.systemPrompt) {
		role.systemPrompt =
			`You are the ${role.name} Role Profile in a Pi-native Delegated Task. ` +
			"Use only the explicit tools provided by the selected Provider in its Capability Bundle. " +
			"Report concise findings, assumptions and limitations; do not claim actions you did not take.";
	}
	if (!role.description) role.description = `Role Profile ${role.name}`;
	return role;
}

export function publicConfigView(config) {
	return {
		scheduling: { ...config.scheduling },
		defaults: { ...config.defaults },
		budget: { ...config.budget },
		models: {
			allowedModels: [...(config.models.allowedModels ?? [])],
			...(config.models.defaultModel ? { defaultModel: config.models.defaultModel } : {}),
			...(config.models.maxCost !== undefined ? { maxCost: config.models.maxCost } : {}),
		},
		retention: {
			...(config.retention ?? {}),
		},
		roles: Object.keys(config.roles ?? {}),
		sources: [...(config.sources ?? [])],
	};
}
