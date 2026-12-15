/**
 * Recovery Evidence helpers for the Subagent Supervisor (ticket 11).
 *
 * Recovery Evidence records the Executor process identity, launch summary,
 * session, heartbeat and persisted event log so a restarted Supervisor can
 * mutually verify a running Task Run before continuing to observe it.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export const RECOVERY_EVIDENCE_VERSION = 1;

export function sha256(data) {
	return createHash("sha256").update(data).digest("hex");
}

export function sha256Json(value) {
	return sha256(JSON.stringify(value));
}

export function readBootId() {
	try {
		return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
	} catch {
		return undefined;
	}
}

export function readProcStat(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf-8");
		const close = raw.lastIndexOf(")");
		if (close === -1) return undefined;
		const fields = raw
			.slice(close + 2)
			.trim()
			.split(/\s+/);
		// fields[0] is process state (field 3 of proc(5)); starttime is field 22.
		return {
			state: fields[0],
			ppid: Number(fields[1]),
			pgid: Number(fields[2]),
			startTime: fields[19],
		};
	} catch {
		return undefined;
	}
}

export function readProcCmdline(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		const raw = fs.readFileSync(`/proc/${pid}/cmdline`);
		if (raw.length === 0) return undefined;
		// Pi rewrites its process title during startup ("pi\0\0..."); normalizing
		// empty arguments keeps the recorded cmdline stable for verification.
		return raw.toString("utf-8").split("\0").filter((part) => part.length > 0);
	} catch {
		return undefined;
	}
}

export function readProcExe(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		return fs.realpathSync(fs.readlinkSync(`/proc/${pid}/exe`));
	} catch {
		return undefined;
	}
}

export function readProcCwd(pid) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	try {
		return fs.realpathSync(fs.readlinkSync(`/proc/${pid}/cwd`));
	} catch {
		return undefined;
	}
}

function fallbackPs(pid, format) {
	try {
		const output = execFileSync("ps", ["-o", `${format}=`, "-p", String(pid)], {
			encoding: "utf-8",
			timeout: 1000,
		}).trim();
		return output || undefined;
	} catch {
		return undefined;
	}
}

function sleepMsSync(ms) {
	const buffer = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(buffer, 0, 0, ms);
}

function isTransientLauncher(cmdline) {
	if (!Array.isArray(cmdline) || cmdline.length === 0) return false;
	const base = path.basename(String(cmdline[0])).toLowerCase();
	return base === "sh" || base === "bash" || base === "dash" || base === "zsh" || base === "env";
}

export function captureProcessSnapshot(pid, fallbackCommandLine, expectedToken) {
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	let stat;
	let cmdline;
	let cwd;
	let previousCmdline;
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		stat = readProcStat(pid);
		cmdline = readProcCmdline(pid);
		cwd = readProcCwd(pid);
		const tokenMatches =
			!expectedToken || (cmdline && cmdline.some((part) => String(part).includes(String(expectedToken))));
		if (stat && stat.state !== "Z" && cmdline && cmdline.length > 0 && tokenMatches) {
			if (!expectedToken) break;
			if (isTransientLauncher(cmdline)) {
				previousCmdline = undefined;
				sleepMsSync(15);
				continue;
			}
			const signature = JSON.stringify(cmdline);
			if (signature === previousCmdline) break;
			// Wait for shell shims (shebang wrappers) to exec the real runtime so
			// the recorded launch summary matches the long-lived process identity.
			previousCmdline = signature;
			sleepMsSync(60);
			continue;
		}
		previousCmdline = undefined;
		sleepMsSync(10);
	}
	if (!cmdline) cmdline = fallbackCommandLine;
	if (!stat) {
		// Non-procfs platforms: preserve a minimal identity and fail verification
		// unless enough independent evidence is available.
		const lstart = fallbackPs(pid, "lstart");
		if (!lstart) return undefined;
		const pgidRaw = fallbackPs(pid, "pgid");
		const commandLine = cmdline ?? fallbackCommandLine ?? [];
		return {
			pid,
			pgid: pgidRaw ? Number(pgidRaw) : pid,
			startTime: lstart,
			bootId: readBootId(),
			cmdline: commandLine,
			cmdlineSha256: sha256Json(commandLine),
			cwd: fallbackPs(pid, "cwd"),
			exePath: readProcExe(pid),
		};
	}
	const actualCmdline = cmdline ?? [];
	return {
		pid,
		pgid: stat.pgid,
		startTime: stat.startTime,
		bootId: readBootId(),
		cmdline: actualCmdline,
		cmdlineSha256: sha256Json(actualCmdline),
		cwd: cwd ?? undefined,
		exePath: readProcExe(pid),
	};
}

export function verifyProcessSnapshot(snapshot) {
	if (!snapshot || typeof snapshot !== "object") {
		return { ok: false, reason: "Recovery Evidence has no process identity" };
	}
	const pid = Number(snapshot.pid);
	if (!Number.isInteger(pid) || pid <= 0) {
		return { ok: false, reason: "Recovery Evidence process pid is invalid" };
	}
	const currentBootId = readBootId();
	if (snapshot.bootId && currentBootId && snapshot.bootId !== currentBootId) {
		return { ok: false, reason: "Process boot identity no longer matches the recorded host boot" };
	}
	const current = captureProcessSnapshot(pid, undefined);
	if (!current) {
		return { ok: false, reason: `Executor process ${pid} is no longer present` };
	}
	const stat = readProcStat(pid);
	if (stat && stat.state === "Z") {
		return { ok: false, reason: `Executor process ${pid} is a zombie` };
	}
	if (!snapshot.startTime || current.startTime !== snapshot.startTime) {
		return {
			ok: false,
			reason: `Process identity for pid ${pid} changed (start identity mismatch)`,
		};
	}
	if (Number(snapshot.pgid) !== Number(current.pgid)) {
		return {
			ok: false,
			reason: `Process group identity for pid ${pid} changed`,
		};
	}
	if (!Array.isArray(snapshot.cmdline) || snapshot.cmdline.length === 0) {
		return { ok: false, reason: "Recovery Evidence has no recorded launch command line" };
	}
	if (snapshot.cmdlineSha256 !== sha256Json(snapshot.cmdline)) {
		return { ok: false, reason: "Recorded launch command line digest is inconsistent" };
	}
	if (current.cmdlineSha256 !== snapshot.cmdlineSha256) {
		return { ok: false, reason: `Process command line for pid ${pid} does not match the launch summary` };
	}
	if (snapshot.cwd && current.cwd && snapshot.cwd !== current.cwd) {
		return { ok: false, reason: `Process working directory for pid ${pid} does not match the launch summary` };
	}
	if (snapshot.exePath && current.exePath && snapshot.exePath !== current.exePath) {
		return { ok: false, reason: `Process executable for pid ${pid} does not match the recorded launch summary` };
	}
	return { ok: true, current };
}

export function sessionEvidence(sessionFile) {
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;
	let stat;
	try {
		stat = fs.statSync(sessionFile);
	} catch {
		return undefined;
	}
	if (!stat.isFile() || stat.size <= 0) return undefined;
	let raw;
	try {
		raw = fs.readFileSync(sessionFile);
	} catch {
		return undefined;
	}
	const newline = raw.indexOf(0x0a);
	const headerBytes = newline === -1 ? raw : raw.subarray(0, newline + 1);
	const headerText = (newline === -1 ? raw : raw.subarray(0, newline)).toString("utf-8").trim();
	let header;
	try {
		header = JSON.parse(headerText);
	} catch {
		return undefined;
	}
	if (header?.type !== "session" || typeof header.id !== "string" || !header.id) return undefined;
	return {
		file: sessionFile,
		id: header.id,
		size: stat.size,
		headerSha256: sha256(headerBytes),
	};
}

export function verifySessionEvidence(session, expectedId) {
	if (!session || typeof session !== "object") {
		return { ok: false, reason: "Recovery Evidence has no persisted session evidence" };
	}
	if (!session.file || !fs.existsSync(session.file)) {
		return { ok: false, reason: `Persisted Pi session file is missing: ${session.file ?? "(none)"}` };
	}
	let stat;
	try {
		stat = fs.statSync(session.file);
	} catch (error) {
		return { ok: false, reason: `Persisted Pi session cannot be read: ${String(error)}` };
	}
	if (!stat.isFile() || stat.size <= 0) {
		return { ok: false, reason: "Persisted Pi session file is empty" };
	}
	if (!Number.isFinite(Number(session.size)) || stat.size < Number(session.size)) {
		return { ok: false, reason: "Persisted Pi session shrank relative to Recovery Evidence" };
	}
	let raw;
	try {
		raw = fs.readFileSync(session.file);
	} catch (error) {
		return { ok: false, reason: `Persisted Pi session cannot be read: ${String(error)}` };
	}
	const newline = raw.indexOf(0x0a);
	const headerBytes = newline === -1 ? raw : raw.subarray(0, newline + 1);
	const headerText = (newline === -1 ? raw : raw.subarray(0, newline)).toString("utf-8").trim();
	let header;
	try {
		header = JSON.parse(headerText);
	} catch {
		return { ok: false, reason: "Persisted Pi session header is invalid" };
	}
	if (header?.type !== "session") {
		return { ok: false, reason: "Persisted Pi session header is not a Pi session" };
	}
	if (header.id !== session.id) {
		return { ok: false, reason: "Persisted Pi session id does not match Recovery Evidence" };
	}
	if (expectedId && session.id !== expectedId) {
		return { ok: false, reason: "Persisted Pi session id does not match the Task Run session" };
	}
	if (session.headerSha256 !== sha256(headerBytes)) {
		return { ok: false, reason: "Persisted Pi session header digest does not match Recovery Evidence" };
	}
	return { ok: true, size: stat.size, header };
}

export function filePrefixEvidence(filePath, bytes) {
	const wanted = Math.max(0, Number(bytes) || 0);
	if (!fs.existsSync(filePath)) {
		return { ok: false, reason: `Event log is missing: ${filePath}` };
	}
	const raw = fs.readFileSync(filePath);
	if (raw.length < wanted) {
		return {
			ok: false,
			reason: `Event log was truncated (${raw.length} bytes < recorded ${wanted} bytes)`,
		};
	}
	const prefix = raw.subarray(0, wanted);
	return {
		ok: true,
		bytes: raw.length,
		sha256: sha256(prefix),
		prefixText: prefix.toString("utf-8"),
	};
}

export function atomicWriteJson(filePath, value) {
	fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(path.dirname(filePath), 0o700);
	} catch {
		/* best effort */
	}
	const tmp = path.join(
		path.dirname(filePath),
		`.${path.basename(filePath)}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
	);
	fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf-8", mode: 0o600 });
	try {
		fs.chmodSync(tmp, 0o600);
	} catch {
		/* best effort */
	}
	fs.renameSync(tmp, filePath);
	try {
		fs.chmodSync(filePath, 0o600);
	} catch {
		/* best effort */
	}
}
