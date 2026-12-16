/**
 * User/trusted-project configuration for the Subagent Supervisor.
 *
 * Configuration lives under the Pi agent directory and, only after explicit
 * project confirmation with an audit record, in the project's `.pi` config.
 * Defaults are product semantics: 4 running Executors per workspace, 8 per
 * Supervisor, delegation depth 1 (explicitly at most 2), inherited parent
 * model unless narrowed within allowed/budget bounds, and configurable default
 * timeout/summary/budget/retention.
 */

import { createHash } from "node:crypto";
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
export const KNOWN_WORKSPACE_STRATEGIES = Object.freeze([
	"read-only",
	"isolated-write",
	"git-worktree",
	"staged-artifact-directory",
]);
export const KNOWN_RESULT_CONTRACTS = Object.freeze([
	"findings",
	"plan",
	"review",
	"candidate-commit",
	"reviewed-commit",
	"staged-artifact",
	"external-action",
]);

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeConfig(target, source) {
	if (!isPlainObject(source)) return target;
	for (const [key, value] of Object.entries(source)) {
		if (isPlainObject(value) && isPlainObject(target[key])) mergeConfig(target[key], value);
		else if (Array.isArray(value)) target[key] = value.map((item) => (isPlainObject(item) ? { ...item } : item));
		else if (isPlainObject(value)) target[key] = mergeConfig({}, value);
		else target[key] = value;
	}
	return target;
}

function configFilePathCandidates(agentDir) {
	return [path.resolve(agentDir, "subagent", "config.json")];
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

function parseAgentMarkdownRole(filePath, source = "user") {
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
		source,
		filePath,
		...(body ? { systemPrompt: body } : {}),
		...(frontmatter.bundle !== undefined ? { bundle: frontmatter.bundle } : {}),
		...(frontmatter.bundles !== undefined ? { bundles: listValue(frontmatter.bundles) } : {}),
		...(frontmatter.tools !== undefined ? { tools: listValue(frontmatter.tools) } : {}),
		...(frontmatter.allowedTools !== undefined ? { allowedTools: listValue(frontmatter.allowedTools) } : {}),
	};
	const defaultModel = frontmatter.defaultModel;
	if (typeof defaultModel === "string" && defaultModel.trim()) role.defaultModel = defaultModel.trim();
	if (frontmatter.allowedModels !== undefined) role.allowedModels = listValue(frontmatter.allowedModels);
	const depth = firstPositiveNumber(frontmatter.maxDelegationDepth);
	if (depth !== undefined) role.maxDelegationDepth = depth;
	const allowSubagent = booleanValue(frontmatter.allowSubagent);
	if (allowSubagent !== undefined) role.allowSubagent = allowSubagent;
	if (frontmatter.allowedSubagents !== undefined) role.allowedSubagents = listValue(frontmatter.allowedSubagents);
	const allowApply = booleanValue(frontmatter.allowSubagentApply);
	if (allowApply !== undefined) role.allowSubagentApply = allowApply;
	if (frontmatter.capabilities !== undefined) role.capabilities = listValue(frontmatter.capabilities);
	if (typeof frontmatter.workspaceStrategy === "string") role.workspaceStrategy = frontmatter.workspaceStrategy;
	if (frontmatter.allowedWorkspaceStrategies !== undefined || frontmatter.workspaceStrategies !== undefined) {
		role.allowedWorkspaceStrategies = listValue(
			frontmatter.allowedWorkspaceStrategies ?? frontmatter.workspaceStrategies,
		);
	}
	if (frontmatter.allowedResultContracts !== undefined || frontmatter.resultContracts !== undefined) {
		role.allowedResultContracts = listValue(
			frontmatter.allowedResultContracts ?? frontmatter.resultContracts,
		);
	}
	const maxSideEffect = firstString(frontmatter.maxSideEffect, frontmatter.maxAuthorityPolicy, frontmatter.authorityPolicy);
	if (maxSideEffect) role.maxSideEffect = maxSideEffect;
	return role;
}

function discoverAgentMarkdownRoles(dir, source = "user") {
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
		const role = parseAgentMarkdownRole(path.join(dir, entry.name), source);
		if (role?.name) roles[role.name] = role;
	}
	return roles;
}

function normalizeRawRoles(raw) {
	const roles = {};
	const source = raw.roles;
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
		const provider = firstString(value.provider, value.providerId);
		const id = firstString(value.id, value.model, value.modelId);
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
	const rawList = Array.isArray(value) ? value : typeof value === "string" ? listValue(value) : [value];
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
	if (candidate.id) return candidate.id === "*" || candidate.id === target.id;
	if (candidate.provider) return candidate.provider === "*" || candidate.provider === target.provider;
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
		const input = Number(rawCost.input ?? 0);
		const output = Number(rawCost.output ?? 0);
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
		const entry = { provider, id, key: `${provider}/${id}`, cost, raw };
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
	if (raw.models !== undefined) registerModelEntries(registry, undefined, raw.models);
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
			parseModelsDocument(JSON.parse(fs.readFileSync(candidate, "utf-8")), registry);
		} catch (error) {
			registry.errors.push({ path: candidate, error: error instanceof Error ? error.message : String(error) });
		}
	}
	registry.configured = sawFile && (registry.models.length > 0 || registry.errors.length === 0);
	return registry;
}

// ---------------------------------------------------------------------------
// Project config discovery, explicit confirmation and audit
// ---------------------------------------------------------------------------

function sha256Text(text) {
	return createHash("sha256").update(text).digest("hex");
}

function supervisorStateDir(agentDir) {
	return path.join(agentDir, "subagent-supervisor");
}

function projectTrustStorePath(agentDir) {
	return path.join(supervisorStateDir(agentDir), "project-config-trust.json");
}

function configAuditPath(agentDir) {
	return path.join(supervisorStateDir(agentDir), "config-audit.jsonl");
}

function readTrustStore(agentDir) {
	const file = projectTrustStorePath(agentDir);
	if (!fs.existsSync(file)) return { entries: {} };
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
		if (isPlainObject(parsed?.entries)) return { entries: { ...parsed.entries } };
		return { entries: {} };
	} catch {
		return { entries: {} };
	}
}

function writeTrustStore(agentDir, store) {
	const file = projectTrustStorePath(agentDir);
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {
		/* best effort */
	}
	const tmp = path.join(dir, `.trust-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: "utf-8", mode: 0o600 });
	try {
		fs.chmodSync(tmp, 0o600);
	} catch {
		/* best effort */
	}
	fs.renameSync(tmp, file);
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		/* best effort */
	}
}

function appendConfigAudit(agentDir, entry) {
	const file = configAuditPath(agentDir);
	const dir = path.dirname(file);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {
		/* best effort */
	}
	fs.appendFileSync(file, `${JSON.stringify({ ...entry, timestamp: entry.timestamp ?? new Date().toISOString() })}\n`, {
		encoding: "utf-8",
		mode: 0o600,
	});
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		/* best effort */
	}
}

export function readConfigAudit(agentDir, limit = 50) {
	const file = configAuditPath(agentDir);
	if (!fs.existsSync(file)) return [];
	let lines = [];
	try {
		lines = fs
			.readFileSync(file, "utf-8")
			.split("\n")
			.filter((line) => line.trim());
	} catch {
		return [];
	}
	const entries = [];
	for (const line of lines.slice(-Math.max(1, limit))) {
		try {
			entries.push(JSON.parse(line));
		} catch {
			/* ignore malformed audit line */
		}
	}
	return entries;
}

function findProjectRootForConfig(cwd) {
	if (typeof cwd !== "string" || !cwd.trim()) return undefined;
	let current = path.resolve(cwd);
	while (true) {
		const piDir = path.join(current, ".pi");
		if (
			fs.existsSync(path.join(piDir, "agents")) ||
			fs.existsSync(path.join(piDir, "subagent", "bundles.json")) ||
			fs.existsSync(path.join(piDir, "bundles.json")) ||
			fs.existsSync(path.join(piDir, "subagent", "config.json")) ||
			fs.existsSync(path.join(piDir, "config.json"))
		) {
			return current;
		}
		const parent = path.dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

function projectConfigCandidates(cwd) {
	const root = findProjectRootForConfig(cwd);
	if (!root) return [];
	const piDir = path.join(root, ".pi");
	const files = [];
	const agentsDir = path.join(piDir, "agents");
	if (fs.existsSync(agentsDir)) {
		let entries = [];
		try {
			entries = fs.readdirSync(agentsDir, { withFileTypes: true });
		} catch {
			entries = [];
		}
		for (const entry of entries) {
			if (!entry.name.endsWith(".md")) continue;
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			files.push({ path: path.join(agentsDir, entry.name), kind: "role", baseDir: agentsDir });
		}
		files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	}
	for (const [kind, rel] of [
		["bundle", path.join("subagent", "bundles.json")],
		["bundle", "bundles.json"],
		["config", path.join("subagent", "config.json")],
		["config", "config.json"],
	]) {
		const full = path.join(piDir, rel);
		if (fs.existsSync(full)) files.push({ path: full, kind, baseDir: path.dirname(full) });
	}
	return files;
}

function validateProjectConfigFile(file) {
	let content;
	try {
		content = fs.readFileSync(file.path, "utf-8");
	} catch (error) {
		return { valid: false, error: error instanceof Error ? error.message : String(error) };
	}
	const digest = sha256Text(content);
	if (file.kind === "role") {
		const role = parseAgentMarkdownRole(file.path, "project");
		if (!role) return { valid: false, digest, error: "Project Role Profile is missing valid frontmatter" };
		return { valid: true, digest, document: role };
	}
	let parsed;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		return { valid: false, digest, error: error instanceof Error ? error.message : String(error) };
	}
	if (file.kind === "bundle" && !isPlainObject(parsed) && !Array.isArray(parsed)) {
		return { valid: false, digest, error: "Project Bundle config must be a JSON object or array" };
	}
	if (file.kind === "config" && !isPlainObject(parsed)) {
		return { valid: false, digest, error: "Project config must be a JSON object" };
	}
	return { valid: true, digest, document: parsed };
}

export function getProjectConfigStatus({ agentDir, cwd }) {
	const files = projectConfigCandidates(cwd);
	const store = readTrustStore(agentDir);
	const entries = [];
	const pending = [];
	const trusted = [];
	const invalid = [];
	for (const file of files) {
		const check = validateProjectConfigFile(file);
		const record = store.entries[file.path];
		const isTrusted = Boolean(check.valid && record && record.digest === check.digest);
		const entry = {
			path: file.path,
			kind: file.kind,
			baseDir: file.baseDir,
			digest: check.digest,
			valid: check.valid,
			...(check.error ? { error: check.error } : {}),
			trusted: isTrusted,
			...(isTrusted && record?.trustedAt ? { trustedAt: record.trustedAt } : {}),
		};
		entries.push(entry);
		if (!check.valid) invalid.push(entry);
		else if (isTrusted) trusted.push(entry);
		else pending.push(entry);
	}
	return {
		projectRoot: findProjectRootForConfig(cwd),
		files: entries,
		pending,
		trusted,
		invalid,
		audit: readConfigAudit(agentDir),
	};
}

export function recordProjectConfigDecision({
	agentDir,
	cwd,
	trusted,
	files,
	sourceSession = "unknown",
}) {
	const status = getProjectConfigStatus({ agentDir, cwd });
	const requested = Array.isArray(files) ? files : status.pending;
	const decisions = [];
	for (const request of requested) {
		const current = status.files.find((entry) => entry.path === request?.path);
		if (!current) continue;
		if (typeof request.digest === "string" && request.digest !== current.digest) {
			decisions.push({ path: current.path, digest: current.digest, accepted: false, reason: "digest_changed" });
			appendConfigAudit(agentDir, {
				action: "project-config-invalid",
				scope: "project",
				decision: "denied",
				path: current.path,
				digest: current.digest,
				reason: "Project config changed before confirmation",
				sessionId: sourceSession,
			});
			continue;
		}
		if (!current.valid) {
			decisions.push({ path: current.path, digest: current.digest, accepted: false, reason: "invalid" });
			appendConfigAudit(agentDir, {
				action: "project-config-invalid",
				scope: "project",
				decision: "denied",
				path: current.path,
				digest: current.digest,
				reason: current.error ?? "Invalid project config",
				sessionId: sourceSession,
			});
			continue;
		}
		decisions.push({ path: current.path, digest: current.digest, accepted: true, trusted: Boolean(trusted) });
		if (trusted) {
			const store = readTrustStore(agentDir);
			store.entries[current.path] = {
				digest: current.digest,
				kind: current.kind,
				trustedAt: new Date().toISOString(),
				trustedBy: sourceSession,
			};
			writeTrustStore(agentDir, store);
			appendConfigAudit(agentDir, {
				action: "project-config-confirmed",
				scope: "project",
				decision: "trusted",
				path: current.path,
				digest: current.digest,
				kind: current.kind,
				sessionId: sourceSession,
			});
		} else {
			const store = readTrustStore(agentDir);
			if (store.entries[current.path]?.digest === current.digest) {
				delete store.entries[current.path];
				writeTrustStore(agentDir, store);
			}
			appendConfigAudit(agentDir, {
				action: "project-config-denied",
				scope: "project",
				decision: "denied",
				path: current.path,
				digest: current.digest,
				kind: current.kind,
				sessionId: sourceSession,
			});
		}
	}
	for (const entry of status.invalid) {
		if (requested.some((request) => request?.path === entry.path)) continue;
		appendConfigAudit(agentDir, {
			action: "project-config-invalid",
			scope: "project",
			decision: "ignored",
			path: entry.path,
			digest: entry.digest,
			reason: entry.error ?? "Invalid project config",
			sessionId: sourceSession,
		});
	}
	return { ...getProjectConfigStatus({ agentDir, cwd }), decisions };
}

export function loadTrustedProjectConfig({ agentDir, cwd }) {
	const status = getProjectConfigStatus({ agentDir, cwd });
	const roles = {};
	const bundleDocuments = [];
	const configDocuments = [];
	for (const entry of status.trusted) {
		const file = { path: entry.path, kind: entry.kind, baseDir: entry.baseDir };
		const check = validateProjectConfigFile(file);
		if (!check.valid) continue;
		if (entry.kind === "role") {
			if (check.document?.name) roles[check.document.name] = check.document;
		} else if (entry.kind === "bundle") {
			bundleDocuments.push({ path: entry.path, baseDir: entry.baseDir, document: check.document });
		} else if (entry.kind === "config") {
			configDocuments.push({ path: entry.path, baseDir: entry.baseDir, document: check.document });
		}
	}
	return { status, roles, bundleDocuments, configDocuments };
}

export function loadSubagentConfig({ agentDir, cwd }) {
	const merged = {};
	const sources = [];
	const errors = [];
	const loadFile = (configPath, kind) => {
		if (!configPath || !fs.existsSync(configPath)) return;
		try {
			if (!fs.statSync(configPath).isFile()) return;
		} catch {
			return;
		}
		try {
			const parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
			if (!isPlainObject(parsed)) return;
			mergeConfig(merged, parsed);
			sources.push({ path: configPath, scope: kind });
		} catch (error) {
			errors.push({ path: configPath, error: error instanceof Error ? error.message : String(error) });
		}
	};
	if (agentDir) {
		for (const configPath of configFilePathCandidates(agentDir)) loadFile(configPath, "user");
	}
	if (agentDir && cwd) {
		const trustedProject = loadTrustedProjectConfig({ agentDir, cwd });
		for (const doc of trustedProject.configDocuments) {
			mergeConfig(merged, doc.document);
			sources.push({ path: doc.path, scope: "project" });
		}
	}
	const raw = merged;
	const schedulingRaw = isPlainObject(raw.scheduling) ? raw.scheduling : {};
	const defaultsRaw = isPlainObject(raw.defaults) ? raw.defaults : {};
	const budgetRaw = isPlainObject(raw.budget) ? raw.budget : {};
	const modelPolicyRaw = isPlainObject(raw.models) ? raw.models : {};
	const retentionRaw = isPlainObject(raw.retention) ? raw.retention : {};

	const maxRunningPerWorkspace =
		firstPositiveNumber(schedulingRaw.maxRunningPerWorkspace) ?? DEFAULT_SCHEDULING.maxRunningPerWorkspace;
	const maxRunningPerSupervisor =
		firstPositiveNumber(schedulingRaw.maxRunningPerSupervisor) ?? DEFAULT_SCHEDULING.maxRunningPerSupervisor;
	const configuredDepth = firstPositiveNumber(schedulingRaw.maxDelegationDepth);
	const maxDelegationDepth = Math.min(
		HARD_MAX_DELEGATION_DEPTH,
		Math.max(1, configuredDepth ?? DEFAULT_SCHEDULING.maxDelegationDepth),
	);

	const envTimeout = Number(process.env.PI_SUBAGENT_RUN_TIMEOUT_MS);
	const configuredTimeout = firstNonNegativeNumber(defaultsRaw.timeoutMs);
	const timeoutMs =
		Number.isFinite(envTimeout) && envTimeout > 0
			? Math.floor(envTimeout)
			: configuredTimeout !== undefined && configuredTimeout > 0
				? configuredTimeout
				: DEFAULT_RUN_TIMEOUT_MS;
	const maxTimeoutMs = firstPositiveNumber(defaultsRaw.maxTimeoutMs);
	const summaryMaxChars = firstPositiveNumber(defaultsRaw.summaryMaxChars) ?? DEFAULT_SUMMARY_MAX_CHARS;

	const envRetentionMsRaw = process.env.PI_SUBAGENT_RETENTION_MS;
	const envRetentionDaysRaw = process.env.PI_SUBAGENT_RETENTION_DAYS;
	const envRetentionMs =
		envRetentionMsRaw !== undefined && envRetentionMsRaw !== "" ? firstNonNegativeNumber(envRetentionMsRaw) : undefined;
	const envRetentionDays =
		envRetentionDaysRaw !== undefined && envRetentionDaysRaw !== ""
			? firstNonNegativeNumber(envRetentionDaysRaw)
			: undefined;
	const configuredRetentionMs = firstNonNegativeNumber(retentionRaw.retentionMs);
	const configuredRetentionDays = firstNonNegativeNumber(retentionRaw.days);
	const configuredMaxRetentionDays = firstPositiveNumber(retentionRaw.maxRetentionDays);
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

	const maxTokens = firstPositiveNumber(budgetRaw.maxTokens);
	const maxCost = firstNonNegativeNumber(budgetRaw.maxCost, modelPolicyRaw.maxCost);
	const maxTurns = firstPositiveNumber(budgetRaw.maxTurns);
	const globalAllowedModels = normalizeModelSelectorList(modelPolicyRaw.allowedModels);
	const defaultModel = firstString(modelPolicyRaw.defaultModel);

	const markdownRoles = discoverAgentMarkdownRoles(path.join(agentDir, "agents"), "user");
	const trustedProject = cwd ? loadTrustedProjectConfig({ agentDir, cwd }) : { roles: {} };
	const configRoles = {
		...normalizeRawRoles(raw),
		...trustedProject.roles,
	};
	const roles = { ...markdownRoles };
	for (const [name, role] of Object.entries(configRoles)) {
		roles[name] = roles[name] ? { ...roles[name], ...role } : role;
	}

	return {
		scheduling: { maxRunningPerWorkspace, maxRunningPerSupervisor, maxDelegationDepth },
		defaults: { timeoutMs, maxTimeoutMs, summaryMaxChars },
		budget: { maxTokens, maxCost, maxTurns },
		models: { allowedModels: globalAllowedModels, defaultModel, maxCost },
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

export function normalizeRolePolicy(raw, base = {}) {
	const role = { ...base, ...(isPlainObject(raw) ? raw : {}) };
	role.name = firstString(role.name, base.name);
	if (!role.description && base.description) role.description = base.description;
	if (!role.systemPrompt && base.systemPrompt) role.systemPrompt = base.systemPrompt;
	const rawDefaultModel = raw?.defaultModel ?? base.defaultModel;
	if (rawDefaultModel !== undefined) role.defaultModel = rawDefaultModel;
	const rawAllowedModels = raw?.allowedModels ?? base.allowedModels;
	if (rawAllowedModels !== undefined) role.allowedModels = normalizeModelSelectorList(rawAllowedModels);
	else if (base.allowedModels) role.allowedModels = [...base.allowedModels];
	const rawAllowedSubagents = raw?.allowedSubagents ?? base.allowedSubagents;
	if (rawAllowedSubagents !== undefined) role.allowedSubagents = listValue(rawAllowedSubagents);
	const explicitAllowSubagent = booleanValue(raw?.allowSubagent);
	if (explicitAllowSubagent !== undefined) role.allowSubagent = explicitAllowSubagent;
	else if (role.allowedSubagents?.length) role.allowSubagent = true;
	else role.allowSubagent = Boolean(base.allowSubagent);
	role.allowSubagentApply = Boolean(booleanValue(raw?.allowSubagentApply) ?? booleanValue(base.allowSubagentApply));
	const explicitDepth = firstPositiveNumber(raw?.maxDelegationDepth);
	const depth =
		explicitDepth ??
		base.maxDelegationDepth ??
		(explicitAllowSubagent === true || role.allowedSubagents?.length ? HARD_MAX_DELEGATION_DEPTH : undefined);
	if (depth !== undefined) role.maxDelegationDepth = Math.min(HARD_MAX_DELEGATION_DEPTH, depth);
	if (typeof raw?.bundle === "string" && raw.bundle.trim()) role.bundle = raw.bundle.trim();
	if (raw?.bundles !== undefined) {
		const bundles = listValue(raw.bundles);
		if (bundles.length > 0) role.bundles = bundles;
	}
	if (Array.isArray(raw?.capabilities) || typeof raw?.capabilities === "string") {
		const capabilities = listValue(raw.capabilities);
		if (capabilities.length > 0) role.capabilities = capabilities;
	}
	if (typeof raw?.workspaceStrategy === "string" && raw.workspaceStrategy.trim()) {
		role.workspaceStrategy = raw.workspaceStrategy.trim();
	}
	if (raw?.allowedWorkspaceStrategies !== undefined || raw?.workspaceStrategies !== undefined) {
		role.allowedWorkspaceStrategies = listValue(
			raw.allowedWorkspaceStrategies ?? raw.workspaceStrategies,
		);
	}
	if (raw?.allowedResultContracts !== undefined || raw?.resultContracts !== undefined || raw?.allowedResultTypes !== undefined) {
		role.allowedResultContracts = listValue(
			raw.allowedResultContracts ?? raw.resultContracts ?? raw.allowedResultTypes,
		);
	}
	const authorityPolicyRaw = raw?.authorityPolicy ?? raw?.maxAuthorityPolicy;
	const maxSideEffect = firstString(
		raw?.maxSideEffect,
		typeof authorityPolicyRaw === "string" ? authorityPolicyRaw : undefined,
		isPlainObject(authorityPolicyRaw)
			? firstString(authorityPolicyRaw.maxSideEffect, authorityPolicyRaw.sideEffect, authorityPolicyRaw.max)
			: undefined,
	);
	if (maxSideEffect) role.maxSideEffect = maxSideEffect;
	if (Array.isArray(raw?.tools) || typeof raw?.tools === "string") role.tools = listValue(raw.tools);
	if (Array.isArray(raw?.allowedTools) || typeof raw?.allowedTools === "string") {
		role.allowedTools = listValue(raw.allowedTools);
	}
	if (!Array.isArray(role.capabilities)) {
		role.capabilities = [...(base.capabilities ?? (role.bundle ? [role.bundle] : []))];
	}
	if (!role.bundle) role.bundle = role.bundles?.[0] ?? base.bundle;
	if (!role.bundles) role.bundles = role.bundle ? [role.bundle] : base.bundles;
	if (!role.workspaceStrategy) role.workspaceStrategy = base.workspaceStrategy ?? "read-only";
	if (!role.allowedWorkspaceStrategies) {
		role.allowedWorkspaceStrategies = role.workspaceStrategy ? [role.workspaceStrategy] : ["read-only"];
	}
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
		retention: { ...(config.retention ?? {}) },
		roles: Object.keys(config.roles ?? {}),
		sources: [...(config.sources ?? [])],
	};
}
