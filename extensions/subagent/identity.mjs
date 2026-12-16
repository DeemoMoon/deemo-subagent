/**
 * Shared protocol/build identity for the extension client and Supervisor.
 *
 * Protocol and build identifiers are exchanged during the local IPC handshake.
 * Tests may override them through the process environment to exercise upgrade
 * mismatch paths against a real Supervisor process.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROTOCOL_VERSION = 1;

function computeDefaultBuildId() {
	try {
		const dir = path.dirname(fileURLToPath(import.meta.url));
		const files = [
			"index.ts",
			"client.ts",
			"supervisor.mjs",
			"capabilities.mjs",
			"config.mjs",
			"recovery.mjs",
			"identity.mjs",
			"line.mjs",
			"line.ts",
			"status.mjs",
		];
		const hash = createHash("sha256");
		for (const file of files) {
			const full = path.join(dir, file);
			hash.update(file);
			hash.update("\0");
			if (fs.existsSync(full)) hash.update(fs.readFileSync(full));
			hash.update("\0");
		}
		return `subagent-build-${hash.digest("hex").slice(0, 16)}`;
	} catch {
		return "subagent-build-unknown";
	}
}

const DEFAULT_BUILD_ID = computeDefaultBuildId();

export function currentIdentity() {
	const rawProtocol = process.env.PI_SUBAGENT_PROTOCOL_VERSION;
	const parsedProtocol = rawProtocol !== undefined && rawProtocol !== "" ? Number(rawProtocol) : NaN;
	const protocol = Number.isFinite(parsedProtocol) ? parsedProtocol : DEFAULT_PROTOCOL_VERSION;
	const buildId =
		typeof process.env.PI_SUBAGENT_BUILD_ID === "string" && process.env.PI_SUBAGENT_BUILD_ID.trim()
			? process.env.PI_SUBAGENT_BUILD_ID.trim()
			: DEFAULT_BUILD_ID;
	return { protocol, buildId };
}
