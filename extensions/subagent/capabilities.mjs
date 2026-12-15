/**
 * Explicit Capability Bundles, Provider Descriptors, Capability Probes and
 * Provider Registry for the Subagent Supervisor (ticket 03).
 *
 * The Registry is constructed only from built-in definitions plus explicit
 * user-level Capability Bundle configuration under the Pi agent directory.
 * Ambient Pi extensions/skills/MCP and PATH executables are never scanned or
 * registered implicitly.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { loadSubagentConfig, normalizeRolePolicy } from "./config.mjs";

const BUILTIN_TOOL_NAMES = new Set([
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
]);

export const BUILTIN_ROLES = Object.freeze({
	scout: Object.freeze({
		name: "scout",
		description: "Read-only code reconnaissance Role Profile",
		bundle: "code-read",
		capabilities: Object.freeze(["code-read"]),
		workspaceStrategy: "read-only",
		systemPrompt:
			"You are the scout Role Profile in a Pi-native Delegated Task. " +
			"You may use only the explicit tools provided by the selected Provider in its Capability Bundle. " +
			"Inspect the requested material and report concise findings. Do not claim actions you did not take.",
	}),
	planner: Object.freeze({
		name: "planner",
		description: "Read-only planning Role Profile",
		bundle: "code-read",
		capabilities: Object.freeze(["code-read"]),
		workspaceStrategy: "read-only",
		systemPrompt:
			"You are the planner Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools to inspect the workspace and produce an actionable plan. " +
			"Report assumptions and concrete steps; do not claim changes you did not make.",
	}),
	reviewer: Object.freeze({
		name: "reviewer",
		description: "Read-only code review Role Profile",
		bundle: "code-read",
		capabilities: Object.freeze(["code-read"]),
		workspaceStrategy: "read-only",
		systemPrompt:
			"You are the reviewer Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools to inspect the requested scope. " +
			"Report findings with concrete evidence and limitations; do not claim to have changed files.",
	}),
	implementer: Object.freeze({
		name: "implementer",
		description: "Isolated code change Role Profile",
		bundle: "code-change",
		capabilities: Object.freeze(["code-change"]),
		workspaceStrategy: "isolated-write",
		systemPrompt:
			"You are the implementer Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools. Make bounded changes in the assigned workspace, " +
			"verify what you can, and report exact files and verification evidence.",
	}),
	researcher: Object.freeze({
		name: "researcher",
		description: "Read-only research Role Profile",
		bundle: "research",
		capabilities: Object.freeze(["research"]),
		workspaceStrategy: "read-only",
		systemPrompt:
			"You are the researcher Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools to gather and summarize evidence. " +
			"Keep claims grounded in inspected material and record limitations.",
	}),
	author: Object.freeze({
		name: "author",
		description: "Staged local artifact authoring Role Profile",
		bundle: "local-artifacts",
		capabilities: Object.freeze(["local-artifacts"]),
		workspaceStrategy: "isolated-write",
		systemPrompt:
			"You are the author Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools to draft the requested artifact. " +
			"Report the artifact reference, assumptions and limitations.",
	}),
	analyst: Object.freeze({
		name: "analyst",
		description: "Staged local artifact analysis Role Profile",
		bundle: "local-artifacts",
		capabilities: Object.freeze(["local-artifacts"]),
		workspaceStrategy: "isolated-write",
		systemPrompt:
			"You are the analyst Role Profile in a Pi-native Delegated Task. " +
			"Use only the selected Provider's explicit tools to analyze the requested material and produce structured findings. " +
			"Report evidence, assumptions and limitations.",
	}),
});

function builtinProvider({
	id,
	bundle,
	description,
	capabilities,
	tools,
	sideEffect,
	qualityConstraints,
}) {
	return {
		id,
		bundle,
		bundles: [bundle],
		source: "builtin",
		description,
		capabilities,
		capabilityDescriptors: undefined,
		qualityConstraints,
		validation: {
			method: "result-validator",
			checks: ["non-empty-assistant-response", "persistent-session-saved"],
		},
		sideEffect,
		network: "none",
		credentials: [],
		cost: "inherits-parent-model",
		tools,
		inputResources: [],
		extensions: [],
		skills: [],
		inlineResources: [],
		probe: { type: "builtin", tools },
	};
}

const BUILTIN_BUNDLES = Object.freeze({
	"code-read": Object.freeze({
		name: "code-read",
		description: "Read-only code inspection Capability Bundle",
		sideEffect: "read",
		capabilities: ["code-read"],
		source: "builtin",
		tools: ["read", "grep", "find", "ls"],
		inputResources: [],
		providers: [
			builtinProvider({
				id: "builtin-code-read",
				bundle: "code-read",
				description: "Pi built-in read-only tools for code inspection",
				capabilities: ["code-read"],
				tools: ["read", "grep", "find", "ls"],
				sideEffect: "read",
				qualityConstraints: ["explicit-tool-allowlist", "no-ambient-resources"],
			}),
		],
	}),
	"code-change": Object.freeze({
		name: "code-change",
		description: "Isolated code change Capability Bundle",
		sideEffect: "isolated-write",
		capabilities: ["code-change"],
		source: "builtin",
		tools: ["read", "grep", "find", "ls", "edit", "write"],
		inputResources: [],
		providers: [
			builtinProvider({
				id: "builtin-code-change",
				bundle: "code-change",
				description: "Pi built-in read/edit/write tools for bounded code changes",
				capabilities: ["code-change"],
				tools: ["read", "grep", "find", "ls", "edit", "write"],
				sideEffect: "isolated-write",
				qualityConstraints: ["explicit-tool-allowlist", "no-ambient-resources"],
			}),
		],
	}),
	research: Object.freeze({
		name: "research",
		description: "Read-only local research Capability Bundle",
		sideEffect: "read",
		capabilities: ["research"],
		source: "builtin",
		tools: ["read", "grep", "find", "ls"],
		inputResources: [],
		providers: [
			builtinProvider({
				id: "builtin-research",
				bundle: "research",
				description: "Pi built-in local material inspection tools for research",
				capabilities: ["research"],
				tools: ["read", "grep", "find", "ls"],
				sideEffect: "read",
				qualityConstraints: ["explicit-tool-allowlist", "no-ambient-resources"],
			}),
		],
	}),
	"local-artifacts": Object.freeze({
		name: "local-artifacts",
		description:
			"Local artifact Capability Bundle; concrete document/artifact capabilities come only from explicit Providers",
		sideEffect: "isolated-write",
		capabilities: ["local-artifacts"],
		source: "builtin",
		tools: [],
		inputResources: [],
		// Deliberately no built-in concrete Provider. Missing Provider is blocked
		// rather than guessing an installed document engine or PATH program.
		providers: [],
	}),
});

export function canonicalCapability(value) {
	return String(value ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
}

function asStringArray(value) {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) {
		const result = [];
		for (const item of value) {
			if (typeof item === "string" && item.trim()) result.push(item.trim());
			else if (item && typeof item === "object") {
				const id = item.id ?? item.name ?? item.requirement ?? item.capability;
				if (typeof id === "string" && id.trim()) result.push(id.trim());
			}
		}
		return [...new Set(result)];
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	if (typeof value === "object") {
		const id = value.id ?? value.name ?? value.requirement ?? value.capability;
		return typeof id === "string" && id.trim() ? [id.trim()] : [];
	}
	return [];
}

function normalizeList(value) {
	if (value === undefined || value === null) return [];
	if (Array.isArray(value)) return value.filter((item) => item !== undefined && item !== null);
	if (typeof value === "string") {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter(Boolean);
	}
	return [value];
}

function uniqueStrings(values) {
	const result = [];
	const seen = new Set();
	for (const value of values) {
		if (typeof value !== "string") continue;
		const trimmed = value.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function normalizeToolList(value) {
	return uniqueStrings(normalizeList(value));
}

function normalizeSideEffect(value, fallback = "read") {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const normalized = canonicalCapability(value);
	if (normalized === "none" || normalized === "read" || normalized === "read-only") return "read";
	if (normalized === "write" || normalized === "isolated-write" || normalized === "isolated") return "isolated-write";
	if (normalized === "controlled-delivery" || normalized === "delivery") return "controlled-delivery";
	if (normalized === "external-action" || normalized === "external") return "external-action";
	return value.trim();
}

function resolveResourcePath(value, baseDir, cwd) {
	if (typeof value !== "string" || !value.trim()) return undefined;
	let candidate = value.trim();
	if (candidate.startsWith("~/")) {
		candidate = path.join(process.env.HOME ?? "", candidate.slice(2));
	}
	if (path.isAbsolute(candidate)) return path.normalize(candidate);
	const fromConfig = path.resolve(baseDir, candidate);
	if (fs.existsSync(fromConfig)) return fromConfig;
	const fromCwd = path.resolve(cwd, candidate);
	if (fs.existsSync(fromCwd)) return fromCwd;
	return fromConfig;
}

function normalizeNetwork(value) {
	if (value === undefined || value === null) return "none";
	return value;
}

function normalizeCredentials(value) {
	if (value === undefined || value === null) return [];
	if (typeof value === "string") return value.trim() ? [value.trim()] : [];
	if (Array.isArray(value)) return value.map((item) => (typeof item === "string" ? item : item));
	if (typeof value === "object") {
		return Object.keys(value).filter((key) => value[key] !== false && value[key] !== undefined);
	}
	return [];
}

function normalizeResourceList(rawProvider, bundleDefaults, baseDir, cwd) {
	const extensions = [];
	const skills = [];
	const inputResources = [];
	const inlineResources = [];

	const addPath = (list, target) => {
		const resolved = resolveResourcePath(target, baseDir, cwd);
		if (resolved) list.push(resolved);
	};

	for (const ext of normalizeList(rawProvider.extensions ?? rawProvider.extension ?? bundleDefaults.extensions)) {
		addPath(extensions, typeof ext === "string" ? ext : ext?.path);
	}
	for (const skill of normalizeList(rawProvider.skills ?? rawProvider.skill ?? bundleDefaults.skills)) {
		addPath(skills, typeof skill === "string" ? skill : skill?.path ?? skill?.file);
	}

	const resources = normalizeList(
		rawProvider.inputResources ??
			rawProvider.resources ??
			rawProvider.inputs ??
			rawProvider.contextFiles ??
			bundleDefaults.inputResources,
	);
	for (const resource of resources) {
		if (typeof resource === "string") {
			const resolved = resolveResourcePath(resource, baseDir, cwd);
			if (resolved) inputResources.push({ type: "file", path: resolved });
			continue;
		}
		if (!resource || typeof resource !== "object") continue;
		const type = canonicalCapability(resource.type ?? resource.kind ?? "file");
		if (type === "extension") {
			addPath(extensions, resource.path ?? resource.file ?? resource.source);
		} else if (type === "skill") {
			addPath(skills, resource.path ?? resource.file ?? resource.source);
		} else if (type === "context" || type === "inline" || type === "text") {
			if (typeof resource.content === "string" && resource.content) inlineResources.push(resource.content);
			else if (typeof resource.text === "string" && resource.text) inlineResources.push(resource.text);
		} else {
			const resolved = resolveResourcePath(
				resource.path ?? resource.file ?? resource.source,
				baseDir,
				cwd,
			);
			if (resolved) {
				inputResources.push({
					type: "file",
					path: resolved,
					...(typeof resource.label === "string" ? { label: resource.label } : {}),
				});
			}
			if (typeof resource.content === "string" && resource.content) inlineResources.push(resource.content);
		}
	}

	return {
		extensions: uniqueStrings(extensions),
		skills: uniqueStrings(skills),
		inputResources,
		inlineResources,
	};
}

function normalizeProvider(rawProvider, options) {
	const {
		enclosingBundle,
		bundleDefaults,
		source,
		baseDir,
		cwd,
		index,
	} = options;
	const bundleCandidates = uniqueStrings([
		...asStringArray(rawProvider.bundle),
		...asStringArray(rawProvider.bundles),
		...asStringArray(rawProvider.bundleName),
		...(enclosingBundle ? [enclosingBundle] : []),
	]);
	const bundle = bundleCandidates[0] ?? "code-read";
	const bundles = bundleCandidates.length > 0 ? bundleCandidates : [bundle];

	let capabilities = asStringArray(
		rawProvider.capabilities ??
			rawProvider.capability ??
			rawProvider.requirements ??
			rawProvider.requirement,
	);
	if (capabilities.length === 0) {
		const bundleCapabilities = asStringArray(bundleDefaults.capabilities);
		capabilities = bundleCapabilities.length > 0 ? bundleCapabilities : [bundle];
	}
	const capabilityDescriptors = Array.isArray(rawProvider.capabilities)
		? rawProvider.capabilities.filter((item) => item && typeof item === "object")
		: undefined;

	const tools = normalizeToolList(
		rawProvider.tools ??
			rawProvider.piTools ??
			rawProvider.allowTools ??
			rawProvider.allowedTools ??
			bundleDefaults.tools,
	);

	const resources = normalizeResourceList(rawProvider, bundleDefaults, baseDir, cwd);

	const descriptor = {
		_baseDir: baseDir,
		_cwd: cwd,
		id:
			typeof rawProvider.id === "string" && rawProvider.id.trim()
				? rawProvider.id.trim()
				: typeof rawProvider.providerId === "string" && rawProvider.providerId.trim()
					? rawProvider.providerId.trim()
					: `${bundle}-provider-${index + 1}`,
		bundle,
		bundles,
		source,
		description:
			typeof rawProvider.description === "string"
				? rawProvider.description
				: bundleDefaults.description ?? `Explicit ${bundle} Provider`,
		capabilities,
		...(capabilityDescriptors && capabilityDescriptors.length > 0 ? { capabilityDescriptors } : {}),
		qualityConstraints: normalizeList(
			rawProvider.qualityConstraints ??
				rawProvider.quality ??
				rawProvider.constraints ??
				bundleDefaults.qualityConstraints,
		),
		validation:
			rawProvider.validation ??
				rawProvider.validator ??
				rawProvider.verification ??
				bundleDefaults.validation ??
				"result-validator",
		sideEffect: normalizeSideEffect(
			rawProvider.sideEffect ??
				rawProvider.side_effect ??
				bundleDefaults.sideEffect,
			"read",
		),
		network: normalizeNetwork(rawProvider.network ?? rawProvider.networkRequirement ?? bundleDefaults.network),
		credentials: normalizeCredentials(
			rawProvider.credentials ?? rawProvider.credential ?? rawProvider.credentialsRequirement ?? bundleDefaults.credentials,
		),
		cost: rawProvider.cost ?? rawProvider.costRequirement ?? rawProvider.budget ?? bundleDefaults.cost ?? "none",
		tools,
		inputResources: resources.inputResources,
		extensions: resources.extensions,
		skills: resources.skills,
		inlineResources: resources.inlineResources,
		limitations: normalizeList(
			rawProvider.limitations ??
				rawProvider.knownLimitations ??
				rawProvider.known_limitations ??
				bundleDefaults.limitations,
		),
		probe: rawProvider.probe ?? rawProvider.capabilityProbe ?? rawProvider.availability ?? bundleDefaults.probe,
	};
	return descriptor;
}

function configFilePathCandidates(agentDir) {
	return uniqueStrings([
		path.join(agentDir, "subagent", "bundles.json"),
		path.join(agentDir, "subagent", "providers.json"),
		path.join(agentDir, "subagent", "capabilities.json"),
		path.join(agentDir, "subagent", "capability-bundles.json"),
		path.join(agentDir, "subagent", "provider-registry.json"),
		path.join(agentDir, "subagent-bundles.json"),
		path.join(agentDir, "capability-bundles.json"),
		path.join(agentDir, "bundles.json"),
	].map((item) => path.resolve(item)));
}

function normalizeConfigDocument(raw) {
	if (!raw) return { bundles: [], providers: [] };
	if (Array.isArray(raw)) return { bundles: raw, providers: [] };
	if (typeof raw !== "object") return { bundles: [], providers: [] };

	const bundles = [];
	const providers = [];

	const rawBundles = raw.bundles ?? raw.capabilityBundles ?? raw.capability_bundles;
	if (Array.isArray(rawBundles)) {
		for (const bundle of rawBundles) {
			if (bundle && typeof bundle === "object") bundles.push(bundle);
		}
	} else if (rawBundles && typeof rawBundles === "object") {
		for (const [name, bundle] of Object.entries(rawBundles)) {
			if (bundle && typeof bundle === "object") bundles.push({ ...bundle, name: bundle.name ?? name });
		}
	}

	const rawProviders = raw.providers ?? raw.capabilityProviders ?? raw.capability_providers;
	if (Array.isArray(rawProviders)) {
		for (const provider of rawProviders) {
			if (provider && typeof provider === "object") providers.push(provider);
		}
	} else if (rawProviders && typeof rawProviders === "object") {
		for (const [id, provider] of Object.entries(rawProviders)) {
			if (provider && typeof provider === "object") providers.push({ ...provider, id: provider.id ?? id });
		}
	}

	return { bundles, providers };
}

function cloneBuiltinBundles() {
	const bundles = new Map();
	for (const [name, definition] of Object.entries(BUILTIN_BUNDLES)) {
		bundles.set(name, {
			name,
			description: definition.description,
			sideEffect: definition.sideEffect,
			capabilities: [...definition.capabilities],
			source: definition.source,
			tools: [...definition.tools],
			inputResources: [...definition.inputResources],
			extensions: [],
			skills: [],
			inlineResources: [],
			providerIds: [],
		});
	}
	return bundles;
}

function mergeBundleDefaults(bundle, rawBundle, baseDir, cwd) {
	if (typeof rawBundle.description === "string") bundle.description = rawBundle.description;
	if (rawBundle.sideEffect !== undefined) {
		const explicit = normalizeSideEffect(rawBundle.sideEffect, bundle.sideEffect);
		const order = { read: 0, "isolated-write": 1, "controlled-delivery": 2, "external-action": 3 };
		if ((order[explicit] ?? 0) >= (order[bundle.sideEffect] ?? 0)) bundle.sideEffect = explicit;
	}
	const configuredCapabilities = asStringArray(rawBundle.capabilities ?? rawBundle.capability);
	if (configuredCapabilities.length > 0) {
		bundle.capabilities = uniqueStrings([...bundle.capabilities, ...configuredCapabilities]);
	}
	const resources = normalizeResourceList({}, rawBundle, baseDir, cwd);
	bundle.extensions = uniqueStrings([...(bundle.extensions ?? []), ...resources.extensions]);
	bundle.skills = uniqueStrings([...(bundle.skills ?? []), ...resources.skills]);
	bundle.inputResources = [...(bundle.inputResources ?? []), ...resources.inputResources];
	bundle.inlineResources = [...(bundle.inlineResources ?? []), ...resources.inlineResources];
	return bundle;
}

export function buildRegistry({ agentDir, cwd }) {
	const bundles = cloneBuiltinBundles();
	const providers = new Map();
	const configErrors = [];

	for (const definition of Object.values(BUILTIN_BUNDLES)) {
		const bundle = bundles.get(definition.name);
		for (const provider of definition.providers) {
			providers.set(provider.id, provider);
			bundle.providerIds.push(provider.id);
		}
	}

	const workspaceCwd = path.resolve(cwd || process.cwd());
	for (const configPath of configFilePathCandidates(agentDir)) {
		if (!fs.existsSync(configPath) || !fs.statSync(configPath).isFile()) continue;
		let parsed;
		try {
			parsed = JSON.parse(fs.readFileSync(configPath, "utf-8"));
		} catch (error) {
			configErrors.push({ path: configPath, error: error instanceof Error ? error.message : String(error) });
			continue;
		}
		const baseDir = path.dirname(configPath);
		const normalized = normalizeConfigDocument(parsed);

		for (const rawBundle of normalized.bundles) {
			const bundleName =
				typeof rawBundle.name === "string" && rawBundle.name.trim() ? rawBundle.name.trim() : undefined;
			if (!bundleName) continue;
			let bundle = bundles.get(bundleName);
			if (!bundle) {
				bundle = {
					name: bundleName,
					description:
						typeof rawBundle.description === "string"
							? rawBundle.description
							: `User-defined ${bundleName} Capability Bundle`,
					sideEffect: normalizeSideEffect(rawBundle.sideEffect, "read"),
					capabilities: asStringArray(rawBundle.capabilities ?? rawBundle.capability).length
						? asStringArray(rawBundle.capabilities ?? rawBundle.capability)
						: [bundleName],
					source: "user",
					tools: normalizeToolList(rawBundle.tools),
					inputResources: [],
					extensions: [],
					skills: [],
					inlineResources: [],
					providerIds: [],
					qualityConstraints: normalizeList(rawBundle.qualityConstraints),
					validation: rawBundle.validation,
					network: rawBundle.network,
					credentials: rawBundle.credentials,
					cost: rawBundle.cost,
					probe: rawBundle.probe,
				};
				bundles.set(bundleName, bundle);
			} else {
				mergeBundleDefaults(bundle, rawBundle, baseDir, workspaceCwd);
			}

			const rawBundleProviders = normalizeList(rawBundle.providers);
			const hasProviderFields =
				rawBundle.providers !== undefined ||
				rawBundle.tools !== undefined ||
				rawBundle.extensions !== undefined ||
				rawBundle.skills !== undefined ||
				rawBundle.inputResources !== undefined ||
				rawBundle.resources !== undefined ||
				rawBundle.probe !== undefined ||
				rawBundle.capabilityProbe !== undefined;
			const providerList = [...rawBundleProviders];
			if (hasProviderFields && rawBundleProviders.length === 0 && rawBundle.providers === undefined) {
				providerList.push({
					id: rawBundle.providerId ?? rawBundle.id,
					bundle: bundleName,
					...rawBundle,
				});
			}

			for (let index = 0; index < providerList.length; index++) {
				const rawProvider = providerList[index];
				if (!rawProvider || typeof rawProvider !== "object") continue;
				const provider = normalizeProvider(rawProvider, {
					enclosingBundle: bundleName,
					bundleDefaults: bundle,
					source: "user",
					baseDir,
					cwd: workspaceCwd,
					index,
				});
				providers.set(provider.id, provider);
				for (const providerBundleName of provider.bundles) {
					if (!bundles.has(providerBundleName)) {
						bundles.set(providerBundleName, {
							name: providerBundleName,
							description: `User-defined ${providerBundleName} Capability Bundle`,
							sideEffect: provider.sideEffect,
							capabilities: [providerBundleName],
							source: "user",
							tools: provider.tools,
							inputResources: [],
							extensions: [],
							skills: [],
							inlineResources: [],
							providerIds: [],
						});
					}
					const providerBundle = bundles.get(providerBundleName);
					if (!providerBundle.providerIds.includes(provider.id)) {
						providerBundle.providerIds.push(provider.id);
					}
				}
			}
		}

		for (let index = 0; index < normalized.providers.length; index++) {
			const rawProvider = normalized.providers[index];
			const bundleName = asStringArray(rawProvider.bundle ?? rawProvider.bundles ?? rawProvider.bundleName)[0];
			const bundle = bundleName ? bundles.get(bundleName) : undefined;
			const provider = normalizeProvider(rawProvider, {
				enclosingBundle: bundleName,
				bundleDefaults: bundle ?? {},
				source: "user",
				baseDir,
				cwd: workspaceCwd,
				index,
			});
			providers.set(provider.id, provider);
			for (const providerBundleName of provider.bundles) {
				if (!bundles.has(providerBundleName)) {
					bundles.set(providerBundleName, {
						name: providerBundleName,
						description: `User-defined ${providerBundleName} Capability Bundle`,
						sideEffect: provider.sideEffect,
						capabilities: [providerBundleName],
						source: "user",
						tools: provider.tools,
						inputResources: [],
						extensions: [],
						skills: [],
						inlineResources: [],
						providerIds: [],
					});
				}
				const providerBundle = bundles.get(providerBundleName);
				if (!providerBundle.providerIds.includes(provider.id)) {
					providerBundle.providerIds.push(provider.id);
				}
			}
		}
	}

	return {
		bundles: [...bundles.values()],
		providers: [...providers.values()],
		roles: Object.values(BUILTIN_ROLES),
		configErrors,
	};
}

function checkPathExecutable(target) {
	if (!target || typeof target !== "string") return { passed: false, evidence: "No executable declared" };
	if (target.includes(path.sep)) {
		const resolved = path.resolve(target);
		try {
			fs.accessSync(resolved, fs.constants.X_OK);
			return { passed: true, evidence: `Executable available: ${resolved}` };
		} catch {
			return { passed: false, evidence: `Executable missing or not executable: ${resolved}` };
		}
	}
	const pathEntries = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
	for (const entry of pathEntries) {
		const candidate = path.join(entry, target);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			return { passed: true, evidence: `Executable available on PATH: ${candidate}` };
		} catch {
			/* keep searching explicitly declared executable */
		}
	}
	return { passed: false, evidence: `Executable not found: ${target}` };
}

function checkEnvRequirement(names) {
	const list = normalizeList(names).filter((item) => typeof item === "string" && item.trim());
	if (list.length === 0) return { passed: true, evidence: "No credential environment variable required" };
	const missing = list.filter((name) => !process.env[name]);
	if (missing.length > 0) {
		return { passed: false, evidence: `Required credential environment not set: ${missing.join(", ")}` };
	}
	return { passed: true, evidence: `Required credential environment present: ${list.join(", ")}` };
}

function probePathFromSpec(spec, provider) {
	const rawPath = spec.path ?? spec.file ?? spec.filePath ?? spec.file_path ?? spec.target;
	if (typeof rawPath !== "string" || !rawPath.trim()) return undefined;
	return resolveResourcePath(rawPath, provider._baseDir ?? process.cwd(), provider._cwd ?? process.cwd());
}

function runProbeSpec(spec, provider) {
	if (spec === undefined || spec === null) {
		return { passed: true, evidence: "No additional runtime probe declared" };
	}
	if (Array.isArray(spec)) {
		const results = spec.map((item) => runProbeSpec(item, provider));
		const failed = results.filter((result) => !result.passed);
		return {
			passed: failed.length === 0,
			evidence: results.map((result) => result.evidence).filter(Boolean).join("; "),
		};
	}
	if (typeof spec === "string") {
		const trimmed = spec.trim();
		const lower = trimmed.toLowerCase();
		if (["none", "always", "builtin", "true", "ready", "ok"].includes(lower)) {
			return { passed: true, evidence: `Probe ${trimmed} passed` };
		}
		if (lower.startsWith("file:") || lower.startsWith("path:")) {
			const target = trimmed.slice(trimmed.indexOf(":") + 1).trim();
			const resolved = resolveResourcePath(target, provider._baseDir ?? process.cwd(), provider._cwd ?? process.cwd());
			return fs.existsSync(resolved)
				? { passed: true, evidence: `Probe file exists: ${resolved}` }
				: { passed: false, evidence: `Probe file missing: ${resolved}` };
		}
		if (lower.startsWith("env:")) {
			const name = trimmed.slice(4).trim();
			return checkEnvRequirement([name]);
		}
		if (lower.startsWith("executable:") || lower.startsWith("command:")) {
			const target = trimmed.slice(trimmed.indexOf(":") + 1).trim();
			return checkPathExecutable(target);
		}
		const resolved = resolveResourcePath(trimmed, provider._baseDir ?? process.cwd(), provider._cwd ?? process.cwd());
		return fs.existsSync(resolved)
			? { passed: true, evidence: `Probe path exists: ${resolved}` }
			: { passed: false, evidence: `Probe path missing: ${resolved}` };
	}
	if (typeof spec !== "object") {
		return { passed: false, evidence: "Unsupported Capability Probe descriptor" };
	}

	if (Array.isArray(spec.all)) {
		return runProbeSpec(spec.all, provider);
	}
	if (Array.isArray(spec.checks)) {
		return runProbeSpec(spec.checks, provider);
	}
	if (Array.isArray(spec.and)) {
		return runProbeSpec(spec.and, provider);
	}
	if (Array.isArray(spec.any) || Array.isArray(spec.or)) {
		const results = (spec.any ?? spec.or).map((item) => runProbeSpec(item, provider));
		const passed = results.some((result) => result.passed);
		return {
			passed,
			evidence: results.map((result) => result.evidence).filter(Boolean).join("; "),
		};
	}

	const type = canonicalCapability(spec.type ?? spec.kind ?? spec.probeType ?? "");
	if (type === "builtin" || type === "static" || type === "none" || type === "always") {
		const tools = normalizeToolList(spec.tools ?? provider.tools);
		const unsupported = tools.filter((tool) => !BUILTIN_TOOL_NAMES.has(tool));
		if (unsupported.length > 0 && (provider.extensions?.length ?? 0) === 0) {
			return {
				passed: false,
				evidence: `Declared Provider tools are not available as built-in tools and no explicit extension is declared: ${unsupported.join(", ")}`,
			};
		}
		return { passed: true, evidence: `Built-in capability probe passed for ${tools.join(", ") || "no tools"}` };
	}
	if (type === "file" || type === "path" || type === "exists" || type === "file-exists" || type === "file_exists" || type === "resource") {
		const resolved = probePathFromSpec(spec, provider);
		if (!resolved) return { passed: false, evidence: "File probe did not declare a path" };
		const exists = fs.existsSync(resolved);
		if (spec.absent === true || spec.mustNotExist === true) {
			return exists
				? { passed: false, evidence: `Probe path should be absent: ${resolved}` }
				: { passed: true, evidence: `Probe confirmed absent: ${resolved}` };
		}
		if (!exists) return { passed: false, evidence: `Probe file missing: ${resolved}` };
		const expectedEquals = spec.equals ?? spec.contentEquals;
		const expectedContains = spec.contains ?? spec.contentContains ?? spec.contentIncludes;
		if (typeof expectedEquals === "string") {
			const content = fs.readFileSync(resolved, "utf-8");
			if (content !== expectedEquals) return { passed: false, evidence: `Probe file content mismatch: ${resolved}` };
		}
		if (typeof expectedContains === "string") {
			const content = fs.readFileSync(resolved, "utf-8");
			if (!content.includes(expectedContains)) {
				return { passed: false, evidence: `Probe file does not contain expected content: ${resolved}` };
			}
		}
		return { passed: true, evidence: `Probe file exists: ${resolved}` };
	}
	if (type === "executable" || type === "command" || type === "bin" || type === "which") {
		const target = spec.path ?? spec.command ?? spec.executable ?? spec.name ?? spec.bin;
		const resolved =
			typeof target === "string" && (path.isAbsolute(target) || target.includes(path.sep))
				? resolveResourcePath(target, provider._baseDir ?? process.cwd(), provider._cwd ?? process.cwd())
				: target;
		return checkPathExecutable(resolved);
	}
	if (type === "env" || type === "credential" || type === "credentials") {
		const names = spec.names ?? spec.name ?? spec.vars ?? spec.env ?? spec.credentials;
		return checkEnvRequirement(names);
	}
	if (type === "tools" || type === "tool" || type === "builtin-tools") {
		const tools = normalizeToolList(spec.tools ?? provider.tools);
		const unsupported = tools.filter((tool) => !BUILTIN_TOOL_NAMES.has(tool));
		if (unsupported.length > 0 && (provider.extensions?.length ?? 0) === 0) {
			return { passed: false, evidence: `Unavailable tools: ${unsupported.join(", ")}` };
		}
		return { passed: true, evidence: `Tools available: ${tools.join(", ")}` };
	}
	if (type === "extension" || type === "skill") {
		const resolved = probePathFromSpec(spec, provider);
		if (!resolved) return { passed: false, evidence: `Probe did not declare a ${type} path` };
		return fs.existsSync(resolved)
			? { passed: true, evidence: `Probe ${type} exists: ${resolved}` }
			: { passed: false, evidence: `Probe ${type} missing: ${resolved}` };
	}

	// Infer simple shapes when authors omit `type`.
	if (spec.path !== undefined || spec.file !== undefined || spec.filePath !== undefined) {
		return runProbeSpec({ ...spec, type: "file" }, provider);
	}
	if (spec.command !== undefined || spec.executable !== undefined || spec.bin !== undefined) {
		return runProbeSpec({ ...spec, type: "executable" }, provider);
	}
	if (spec.env !== undefined || spec.envVar !== undefined || spec.names !== undefined) {
		return runProbeSpec({ ...spec, type: "env", names: spec.names ?? spec.env ?? spec.envVar }, provider);
	}
	if (spec.tools !== undefined) {
		return runProbeSpec({ ...spec, type: "tools" }, provider);
	}
	return { passed: true, evidence: "No additional runtime probe declared" };
}

function checkDeclaredResources(provider) {
	const evidence = [];
	const missing = [];
	const check = (label, target) => {
		if (!target) return;
		if (!fs.existsSync(target)) missing.push(`${label} missing: ${target}`);
	};
	for (const extension of provider.extensions ?? []) check("extension", extension);
	for (const skill of provider.skills ?? []) check("skill", skill);
	for (const resource of provider.inputResources ?? []) {
		if (resource && typeof resource === "object" && resource.path) check(`${resource.type ?? "resource"}`, resource.path);
	}
	if (missing.length > 0) return { passed: false, evidence: missing };
	if (evidence.length > 0) return { passed: true, evidence };
	return { passed: true, evidence: [] };
}

export function evaluateProviderProbe(provider) {
	const checkedAt = new Date().toISOString();
	const evidence = [];
	let passed = true;

	const resourceCheck = checkDeclaredResources(provider);
	evidence.push(...resourceCheck.evidence);
	if (!resourceCheck.passed) passed = false;

	const custom = runProbeSpec(provider.probe, provider);
	evidence.push(...(custom.evidence ? [custom.evidence] : []));
	if (!custom.passed) passed = false;

	// If a Provider declares custom Pi tools, they must come from an explicitly
	// declared extension (not from ambient extension discovery).
	if (passed) {
		const customTools = (provider.tools ?? []).filter((tool) => !BUILTIN_TOOL_NAMES.has(tool));
		if (customTools.length > 0 && (provider.extensions?.length ?? 0) === 0) {
			passed = false;
			evidence.push(
				`Declared tools require an explicit extension resource: ${customTools.join(", ")}`,
			);
		}
	}

	return {
		passed,
		checkedAt,
		evidence: evidence.length > 0 ? evidence : ["Capability Probe passed"],
	};
}

export function providerDescriptor(provider) {
	const descriptor = {
		id: provider.id,
		bundle: provider.bundle,
		...(provider.bundles && provider.bundles.length > 1 ? { bundles: [...provider.bundles] } : {}),
		description: provider.description,
		capabilities: [...(provider.capabilities ?? [])],
		...(provider.capabilityDescriptors ? { capabilityDescriptors: provider.capabilityDescriptors } : {}),
		qualityConstraints: [...(provider.qualityConstraints ?? [])],
		validation: provider.validation,
		sideEffect: provider.sideEffect,
		network: provider.network,
		credentials: Array.isArray(provider.credentials) ? [...provider.credentials] : provider.credentials,
		cost: provider.cost,
		tools: [...(provider.tools ?? [])],
		inputResources: [...(provider.inputResources ?? [])],
		extensions: [...(provider.extensions ?? [])],
		skills: [...(provider.skills ?? [])],
		...(Array.isArray(provider.limitations) && provider.limitations.length > 0
			? { limitations: [...provider.limitations] }
			: {}),
	};
	return descriptor;
}

export function providerView(provider, probe = evaluateProviderProbe(provider)) {
	const descriptor = providerDescriptor(provider);
	return {
		...descriptor,
		descriptor,
		source: provider.source ?? "user",
		probe,
		available: probe.passed,
		status: probe.passed ? "available" : "unavailable",
	};
}

function bundleView(bundle) {
	return {
		name: bundle.name,
		description: bundle.description,
		sideEffect: bundle.sideEffect,
		capabilities: [...(bundle.capabilities ?? [])],
		source: bundle.source ?? "builtin",
		tools: [...(bundle.tools ?? [])],
		inputResources: [...(bundle.inputResources ?? [])],
		extensions: [...(bundle.extensions ?? [])],
		skills: [...(bundle.skills ?? [])],
		providerIds: [...(bundle.providerIds ?? [])],
		providers: [...(bundle.providerIds ?? [])],
	};
}

function roleView(role) {
	return {
		name: role.name,
		description: role.description,
		bundle: role.bundle,
		bundles: role.bundles ?? [role.bundle],
		capabilities: [...(role.capabilities ?? [role.bundle])],
		workspaceStrategy: role.workspaceStrategy,
		...(role.defaultModel !== undefined ? { defaultModel: role.defaultModel } : {}),
		...(role.allowedModels?.length ? { allowedModels: [...role.allowedModels] } : {}),
		...(role.maxDelegationDepth !== undefined ? { maxDelegationDepth: role.maxDelegationDepth } : {}),
		...(role.allowSubagent ? { allowSubagent: true } : {}),
		...(role.allowedSubagents?.length ? { allowedSubagents: [...role.allowedSubagents] } : {}),
	};
}

export function loadRoleProfiles({ agentDir, cwd }) {
	const config = loadSubagentConfig({ agentDir });
	const roles = {};
	for (const [name, role] of Object.entries(BUILTIN_ROLES)) {
		roles[name] = normalizeRolePolicy({}, role);
	}
	for (const [name, rawRole] of Object.entries(config.roles ?? {})) {
		roles[name] = normalizeRolePolicy(rawRole, roles[name] ?? {});
	}
	return roles;
}

function providerMatchesCapabilities(provider, requiredCapabilities) {
	const supported = new Set();
	for (const capability of provider.capabilities ?? []) supported.add(canonicalCapability(capability));
	for (const bundle of provider.bundles ?? [provider.bundle]) supported.add(canonicalCapability(bundle));
	for (const descriptor of provider.capabilityDescriptors ?? []) {
		for (const key of ["id", "name", "requirement", "capability"]) {
			if (typeof descriptor[key] === "string") supported.add(canonicalCapability(descriptor[key]));
		}
	}
	return requiredCapabilities.every((capability) => supported.has(canonicalCapability(capability)));
}

export function collectRequestedCapabilities(params) {
	const values = [];
	const add = (value) => {
		if (value === undefined || value === null) return;
		if (typeof value === "string") {
			if (value.trim()) values.push(value.trim());
			return;
		}
		if (Array.isArray(value)) {
			for (const item of value) {
				if (typeof item === "string" && item.trim()) values.push(item.trim());
				else if (item && typeof item === "object") {
					const id = item.id ?? item.name ?? item.requirement ?? item.capability;
					if (typeof id === "string" && id.trim()) values.push(id.trim());
				}
			}
		}
	};
	add(params.capability);
	add(params.capabilities);
	add(params.requirement);
	add(params.requirements);
	return uniqueStrings(values);
}

export function listRegistry({ agentDir, cwd, roleName, bundle, capability, capabilities }) {
	const registry = buildRegistry({ agentDir, cwd });
	const requested = uniqueStrings([
		...collectRequestedCapabilities({ capability, capabilities }),
	]);
	const requestedBundle = typeof bundle === "string" && bundle.trim() ? bundle.trim() : undefined;
	const roleProfiles = loadRoleProfiles({ agentDir, cwd });
	const role = typeof roleName === "string" && roleName.trim() ? roleProfiles[roleName.trim()] : undefined;

	let providerEntries = registry.providers.map((provider) => {
		const probe = evaluateProviderProbe(provider);
		return { provider, view: providerView(provider, probe) };
	});

	if (role) {
		const allowed = new Set(role.bundles ?? [role.bundle]);
		providerEntries = providerEntries.filter(({ provider }) =>
			(provider.bundles ?? [provider.bundle]).some((name) => allowed.has(name)),
		);
	}
	if (requestedBundle) {
		providerEntries = providerEntries.filter(({ provider }) =>
			(provider.bundles ?? [provider.bundle]).includes(requestedBundle),
		);
	}
	if (requested.length > 0) {
		providerEntries = providerEntries.filter(({ provider }) =>
			providerMatchesCapabilities(provider, requested),
		);
	}

	return {
		bundles: registry.bundles.map(bundleView),
		roles: Object.values(roleProfiles).map(roleView),
		providers: providerEntries.map(({ view }) => view),
		count: providerEntries.length,
		...(registry.configErrors.length > 0 ? { configErrors: registry.configErrors } : {}),
	};
}

function candidateSummary(view) {
	return {
		id: view.id,
		bundle: view.bundle,
		capabilities: view.capabilities,
		sideEffect: view.sideEffect,
		tools: view.tools,
		available: view.available,
		probe: view.probe,
	};
}

export function resolveProviderSelection({
	agentDir,
	cwd,
	roleName,
	capabilities,
	requestedProvider,
	requestedBundle,
}) {
	const registry = buildRegistry({ agentDir, cwd });
	const roleProfiles = loadRoleProfiles({ agentDir, cwd });
	const role = roleProfiles[roleName];
	if (!role) {
		return {
			ok: false,
			reason: `Unknown Role Profile: ${roleName}. Available: ${Object.keys(roleProfiles).join(", ")}`,
			nextActions: ["Choose an available Role Profile"],
			requiredCapabilities: [],
			bundle: undefined,
			candidates: [],
			evidence: [],
		};
	}

	const allowedBundles = role.bundles ?? [role.bundle];
	let bundleName = role.bundle;
	if (typeof requestedBundle === "string" && requestedBundle.trim()) {
		const requested = requestedBundle.trim();
		if (!allowedBundles.includes(requested)) {
			return {
				ok: false,
				reason: `Capability Bundle ${requested} is not allowed for Role Profile ${role.name}; allowed: ${allowedBundles.join(", ")}`,
				nextActions: ["Omit bundle or choose the Role Profile's allowed Capability Bundle"],
				requiredCapabilities: [],
				bundle: role.bundle,
				requestedBundle: requested,
				candidates: [],
				evidence: [],
			};
		}
		bundleName = requested;
	}

	const explicitCapabilities = collectRequestedCapabilities({ capabilities });
	const requiredCapabilities =
		explicitCapabilities.length > 0
			? explicitCapabilities
			: [...(role.capabilities ?? [role.bundle])];

	const evaluated = registry.providers.map((provider) => {
		const probe = evaluateProviderProbe(provider);
		return { provider, probe, view: providerView(provider, probe) };
	});

	const inRoleBundle = evaluated.filter(({ provider }) =>
		(provider.bundles ?? [provider.bundle]).some((name) => allowedBundles.includes(name)),
	);
	const capabilityMatches = inRoleBundle.filter(({ provider }) =>
		providerMatchesCapabilities(provider, requiredCapabilities),
	);
	const availableMatches = capabilityMatches.filter(({ probe }) => probe.passed);

	const requestedProviderId =
		typeof requestedProvider === "string" && requestedProvider.trim()
			? requestedProvider.trim()
			: undefined;

	if (requestedProviderId) {
		const found =
			evaluated.find(({ provider }) => provider.id === requestedProviderId) ??
			evaluated.find(
				({ provider }) => provider.id.toLowerCase() === requestedProviderId.toLowerCase(),
			);
		if (!found) {
			return {
				ok: false,
				reason: `Provider not found in Provider Registry: ${requestedProviderId}`,
				nextActions: ["Use action providers to list available Providers"],
				requiredCapabilities,
				bundle: bundleName,
				requestedProvider: requestedProviderId,
				candidates: availableMatches.map(({ view }) => candidateSummary(view)),
				evidence: [],
			};
		}
		if (!inRoleBundle.includes(found)) {
			return {
				ok: false,
				reason: `Provider ${found.provider.id} is not part of an enabled Capability Bundle for Role Profile ${role.name}`,
				nextActions: ["Choose a Provider from the Role Profile's enabled Capability Bundle"],
				requiredCapabilities,
				bundle: bundleName,
				requestedProvider: requestedProviderId,
				candidates: availableMatches.map(({ view }) => candidateSummary(view)),
				evidence: [],
			};
		}
		if (!providerMatchesCapabilities(found.provider, requiredCapabilities)) {
			return {
				ok: false,
				reason: `Provider ${found.provider.id} does not provide required Capability Requirement: ${requiredCapabilities.join(", ")}`,
				nextActions: ["Choose a Provider that declares the required Capability Requirement"],
				requiredCapabilities,
				bundle: bundleName,
				requestedProvider: requestedProviderId,
				candidates: availableMatches.map(({ view }) => candidateSummary(view)),
				evidence: [],
			};
		}
		if (!found.probe.passed) {
			return {
				ok: false,
				reason: `Provider ${found.provider.id} failed Capability Probe: ${found.probe.evidence.join("; ")}`,
				nextActions: ["Resolve the Capability Probe failure or select another Provider"],
				requiredCapabilities,
				bundle: bundleName,
				requestedProvider: requestedProviderId,
				candidates: capabilityMatches.map(({ view }) => candidateSummary(view)),
				evidence: [found.probe.evidence.join("; ")],
			};
		}
		return {
			ok: true,
			provider: found.provider,
			providerView: found.view,
			probe: found.probe,
			role,
			bundle: bundleName,
			requiredCapabilities,
			autoSelected: false,
			candidates: [candidateSummary(found.view)],
			evidence: [...found.probe.evidence],
		};
	}

	if (availableMatches.length === 0) {
		const failedProbes = capabilityMatches.filter(({ probe }) => !probe.passed);
		if (failedProbes.length > 0) {
			const detail = failedProbes
				.map(({ provider, probe }) => `${provider.id}: ${probe.evidence.join("; ")}`)
				.join(" | ");
			return {
				ok: false,
				reason: `No available Provider for Role Profile ${role.name} (${requiredCapabilities.join(", ")}); Capability Probe failed: ${detail}`,
				nextActions: [
					"Resolve the declared Provider Capability Probe or add an available explicit Capability Bundle Provider",
				],
				requiredCapabilities,
				bundle: bundleName,
				candidates: capabilityMatches.map(({ view }) => candidateSummary(view)),
				evidence: failedProbes.flatMap(({ probe }) => probe.evidence),
			};
		}
		if (inRoleBundle.length > 0) {
			return {
				ok: false,
				reason: `No Provider satisfies Capability Requirement (${requiredCapabilities.join(", ")}) in Capability Bundle ${bundleName} for Role Profile ${role.name}`,
				nextActions: [
					"Add or enable an explicit Capability Bundle Provider that satisfies the Capability Requirement",
				],
				requiredCapabilities,
				bundle: bundleName,
				candidates: [],
				evidence: [],
			};
		}
		return {
			ok: false,
			reason: `No Provider is registered for Capability Bundle ${bundleName} (required by Role Profile ${role.name})`,
			nextActions: [
				"Add an explicit user-level Capability Bundle Provider fixture for this Bundle; missing Provider is blocked",
			],
			requiredCapabilities,
			bundle: bundleName,
			candidates: [],
			evidence: [],
		};
	}

	if (availableMatches.length > 1) {
		const ids = availableMatches.map(({ provider }) => provider.id);
		return {
			ok: false,
			reason: `Multiple Providers satisfy Role Profile ${role.name} (${requiredCapabilities.join(", ")}); select one via provider: ${ids.join(", ")}`,
			nextActions: [`Re-run with provider set to one of: ${ids.join(", ")}`],
			requiredCapabilities,
			bundle: bundleName,
			candidates: availableMatches.map(({ view }) => candidateSummary(view)),
			evidence: [],
		};
	}

	const selected = availableMatches[0];
	return {
		ok: true,
		provider: selected.provider,
		providerView: selected.view,
		probe: selected.probe,
		role,
		bundle: bundleName,
		requiredCapabilities,
		autoSelected: true,
		candidates: [candidateSummary(selected.view)],
		evidence: [...selected.probe.evidence],
	};
}

export function resolveRole(roleName, options = {}) {
	if (options && typeof options === "object" && options.agentDir) {
		return loadRoleProfiles(options)[roleName];
	}
	return BUILTIN_ROLES[roleName];
}
