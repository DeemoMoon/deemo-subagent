import { spawn } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Socket } from "node:net";
import { Type, type Static } from "typebox";
import {
	createEditToolDefinition, createLsToolDefinition, createReadToolDefinition,
	createWriteToolDefinition, type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const MAX_MATCHES = 1_000;
const MAX_OUTPUT = 256 * 1024;
const FindParams = Type.Object({
	pattern: Type.String({ description: "Filename glob (no slashes). Use path for the directory." }),
	path: Type.Optional(Type.String()),
	limit: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_MATCHES })),
}, { additionalProperties: false });
const GrepParams = Type.Object({
	pattern: Type.String({ description: "Regex unless literal is true." }),
	path: Type.Optional(Type.String()),
	glob: Type.Optional(Type.String()),
	ignoreCase: Type.Optional(Type.Boolean()),
	literal: Type.Optional(Type.Boolean()),
	limit: Type.Optional(Type.Number({ minimum: 1, maximum: MAX_MATCHES })),
}, { additionalProperties: false });
type FindInput = Static<typeof FindParams>;
type GrepInput = Static<typeof GrepParams>;

function checkedPath(root: string, value: unknown, mustExist: boolean, writable = false): string {
	const path = value ?? ".";
	if (typeof path !== "string" || path.startsWith("@") || path.startsWith("~") || path.startsWith("file:") || path.includes("\0")) {
		throw new Error("Use a path inside the subagent workspace.");
	}
	const target = resolve(root, path);
	const fromRoot = relative(root, target);
	const parts = fromRoot.split(sep).filter(Boolean);
	if (isAbsolute(fromRoot) || parts[0] === ".." || parts.some((part) => part.toLowerCase() === ".git")) {
		throw new Error("Path is outside the subagent workspace or points to Git metadata.");
	}
	if (/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/.test(target)) throw new Error("Unsupported whitespace in workspace path.");
	let current = root;
	for (const part of parts) {
		current = join(current, part);
		const info = lstatSync(current, { throwIfNoEntry: false });
		if (!info) {
			if (mustExist) throw new Error("Path does not exist in the subagent workspace.");
			break;
		}
		if (info.isSymbolicLink()) throw new Error("Subagent file tools cannot follow a symbolic link.");
		if (!info.isDirectory() && !info.isFile()) throw new Error("Subagent file tools accept only files and directories.");
		if (writable && info.isFile() && info.nlink > 1) throw new Error("Subagent cannot write a hard-linked file.");
	}
	return target;
}

function runSearch(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("Search aborted."));
		const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		let bytes = 0;
		const abort = () => child.kill("SIGTERM");
		const cleanup = () => signal?.removeEventListener("abort", abort);
		signal?.addEventListener("abort", abort, { once: true });
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 4 * 1024 * 1024) child.kill("SIGTERM");
			else stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-2_000); });
		child.once("error", (error) => { cleanup(); reject(error); });
		child.once("close", (code) => {
			cleanup();
			if (signal?.aborted) return reject(signal.reason ?? new Error("Search aborted."));
			if (bytes > 4 * 1024 * 1024) return reject(new Error("Search output exceeded 4 MiB."));
			if (code !== 0 && code !== 1) return reject(new Error(stderr.trim() || `Search tool exited with code ${code}.`));
			resolve(stdout);
		});
	});
}

function bounded(text: string): string {
	return Buffer.byteLength(text) <= MAX_OUTPUT ? text : `${Buffer.from(text).subarray(0, MAX_OUTPUT).toString("utf8")}\n[output truncated]`;
}

function registerSearchTools(pi: ExtensionAPI, root: string) {
	pi.registerTool({
		name: "find", label: "find", description: "Find files by name, excluding .git and symlinks.",
		parameters: FindParams,
		async execute(_id, input: FindInput, signal: AbortSignal | undefined) {
			const start = checkedPath(root, input.path, true);
			if (input.pattern.includes("/")) throw new Error("Expected a filename glob without slashes. Use path for the directory.");
			const startInfo = await stat(start);
			const limit = Math.min(MAX_MATCHES, Math.max(1, Math.floor(input.limit ?? 1000)));
			const fd = process.env.PI_SUBAGENT_FD_PATH;
			if (!fd) throw new Error("Missing Pi-managed fd executable.");
			const searchRoot = startInfo.isDirectory() ? start : dirname(start);
			const pattern = startInfo.isDirectory() ? input.pattern : basename(start);
			const output = await runSearch(fd, ["--color=never", "--hidden", "--exclude", ".git", "--type", "file", "--max-results", String(limit), "--glob", "--", pattern, searchRoot], searchRoot, signal);
			const matches = output.trim().split(/\r?\n/).filter(Boolean).map((path) => relative(searchRoot, path).split(sep).join("/"));
			return { content: [{ type: "text", text: matches.length ? bounded(matches.join("\n")) : "No files found matching pattern" }], details: undefined };
		},
	});
	pi.registerTool({
		name: "grep", label: "grep", description: "Search text files, excluding .git and symlinks.",
		parameters: GrepParams,
		async execute(_id, input: GrepInput, signal: AbortSignal | undefined) {
			const start = checkedPath(root, input.path, true);
			const rg = process.env.PI_SUBAGENT_RG_PATH;
			if (!rg) throw new Error("Missing Pi-managed rg executable.");
			const args = ["--no-config", "--json", "--line-number", "--color=never", "--hidden"];
			if (input.ignoreCase) args.push("--ignore-case");
			if (input.literal) args.push("--fixed-strings");
			if (input.limit) args.push("--max-count", String(Math.floor(input.limit)));
			if (input.glob) args.push("--glob", input.glob);
			args.push("--glob", "!.git/**", "--glob", "!**/.git/**", "--", input.pattern, start);
			const searchRoot = (await stat(start)).isDirectory() ? start : dirname(start);
			const raw = await runSearch(rg, args, searchRoot, signal);
			const matches: string[] = [];
			for (const line of raw.split(/\r?\n/)) {
				if (!line) continue;
				let event;
				try { event = JSON.parse(line); } catch { continue; }
				if (event.type !== "match") continue;
				const file = event.data?.path?.text ?? start;
				const path = relative(searchRoot, file).split(sep).join("/") || basename(file);
				const text = (event.data?.lines?.text ?? "").replace(/\r?\n$/, "");
				matches.push(`${path}:${event.data.line_number}:${text}`);
				if (matches.length >= Math.min(MAX_MATCHES, Math.max(1, Math.floor(input.limit ?? MAX_MATCHES)))) break;
			}
			return { content: [{ type: "text", text: matches.length ? bounded(matches.join("\n")) : "No matches found" }], details: undefined };
		},
	});
}

// Explicitly loaded in the one-shot child Pi; this is a file-tool policy, not an OS sandbox.
export default function scopeChildTools(pi: ExtensionAPI) {
	const configuredRoot = process.env.PI_SUBAGENT_CHILD_ROOT;
	if (!configuredRoot) throw new Error("Missing subagent child workspace.");
	const root = realpathSync(configuredRoot);
	const writable = process.env.PI_SUBAGENT_CHILD_WRITABLE === "1";
	const allowed = new Set(["read", "grep", "find", "ls", ...(writable ? ["edit", "write"] : [])]);

	pi.on("tool_call", (event) => {
		if (!allowed.has(event.toolName)) return { block: true, reason: "Tool is not allowed in this subagent role." };
		try {
			const input = event.input as { path?: unknown };
			input.path = checkedPath(root, input.path, event.toolName !== "write", event.toolName === "write" || event.toolName === "edit");
		} catch (error) {
			return { block: true, reason: error instanceof Error ? error.message : String(error) };
		}
	});

	const lifeline = new Socket({ fd: 3, readable: true, writable: false });
	const parentGone = () => { process.kill(process.pid, "SIGTERM"); };
	lifeline.once("end", parentGone);
	lifeline.once("error", parentGone);
	lifeline.unref();
	lifeline.resume();
	pi.on("session_shutdown", () => { lifeline.destroy(); });

	pi.registerTool(createReadToolDefinition(root));
	registerSearchTools(pi, root);
	pi.registerTool(createLsToolDefinition(root));
	if (writable) {
		pi.registerTool(createEditToolDefinition(root));
		pi.registerTool(createWriteToolDefinition(root));
	}
}
