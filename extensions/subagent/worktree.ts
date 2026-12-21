import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const GIT = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].find((path) => existsSync(path));

export type Worktree = { path: string; base: string };
export type Candidate = { commit: string; base: string; worktree: string };

async function git(cwd: string, args: string[], signal?: AbortSignal, beforeMainCommand?: () => void): Promise<string> {
	signal?.throwIfAborted();
	if (!GIT) throw new Error("Git is required at a standard system path.");
	// Ignore inherited Git redirection; a child must not stage the parent's index.
	const env: NodeJS.ProcessEnv = {
		HOME: process.env.HOME,
		PATH: "/usr/bin:/bin:/usr/local/bin",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
	};
	try {
		const options = { env, timeout: 30_000, maxBuffer: 1024 * 1024, signal };
		const { stdout: filterKeys } = await exec(GIT!, ["-C", cwd, "config", "--local", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"], options)
			.catch(() => ({ stdout: "" }));
		const filters = [...new Set(filterKeys.split(/\r?\n/).map((key) => key.match(/^filter\.(.+)\.(?:clean|smudge|process)$/)?.[1]).filter(Boolean))];
		const disabledFilters = filters.flatMap((name) => ["clean", "smudge", "process"].flatMap((action) => ["-c", `filter.${name}.${action}=`]));
		beforeMainCommand?.();
		signal?.throwIfAborted();
		const { stdout } = await exec(GIT!, [
			"-C", cwd, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null",
			...disabledFilters, ...args,
		], options);
		return stdout.trim();
	} catch (error) {
		const cause = error as Error & { stderr?: string };
		throw new Error(`Git ${args[0]} failed: ${cause.stderr?.trim() || cause.message}`, { cause });
	}
}

export async function createWorktree(cwd: string, agentDir: string, signal?: AbortSignal): Promise<Worktree> {
	const source = realpathSync(cwd);
	const root = realpathSync(await git(source, ["rev-parse", "--show-toplevel"], signal));
	const base = await git(root, ["rev-parse", "--verify", "HEAD^{commit}"], signal);
	const parent = realpathSync(agentDir);
	const storage = join(parent, "subagent-worktrees");
	const storageRoot = existsSync(storage) ? realpathSync(storage) : storage;
	const fromRepo = relative(root, storageRoot);
	if (fromRepo === "" || (fromRepo !== ".." && !fromRepo.startsWith(`..${sep}`) && !isAbsolute(fromRepo))) {
		throw new Error("The candidate worktree directory must be outside the parent repository.");
	}
	mkdirSync(storageRoot, { recursive: true, mode: 0o700 });
	const path = mkdtempSync(join(storageRoot, "candidate-"));
	try {
		await git(root, ["worktree", "add", "--detach", "--", path, base], signal);
		return { path, base };
	} catch (error) {
		rmSync(path, { recursive: true, force: true });
		throw error;
	}
}

export async function createCandidate(worktree: Worktree, { signal, beforeCommit }: {
	signal: AbortSignal; beforeCommit: () => void;
}): Promise<Candidate | undefined> {
	await git(worktree.path, ["add", "-A", "--", "."], signal);
	if (!(await git(worktree.path, ["diff", "--cached", "--name-only", "--no-ext-diff"], signal))) return;
	await git(worktree.path, ["-c", "user.name=Pi Subagent", "-c", "user.email=subagent@localhost",
		"commit", "--no-gpg-sign", "-m", "Subagent candidate change"], signal, beforeCommit);
	const commit = await git(worktree.path, ["rev-parse", "HEAD"], signal);
	return { commit, base: worktree.base, worktree: worktree.path };
}
