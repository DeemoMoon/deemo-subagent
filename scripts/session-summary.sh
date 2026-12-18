#!/usr/bin/env bash
# 摘要化 Pi 会话日志，供 retrospective 快速定位实际操作与失败。
#
#   bash scripts/session-summary.sh [session.jsonl]
#
# 未传路径时使用当前会话的 PI_SESSION_FILE。输出忽略 system prompt、工具 schema
# 与 thinking 内容，只显示用户文本、工具调用/结果和可见 assistant 文本。

set -euo pipefail

session="${1:-${PI_SESSION_FILE:-}}"
if [ -z "$session" ]; then
	echo "请传入会话 .jsonl 路径，或设置 PI_SESSION_FILE。" >&2
	exit 64
fi
if [ ! -f "$session" ]; then
	echo "会话文件不存在：$session" >&2
	exit 66
fi

node --input-type=module - "$session" <<'NODE'
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

const file = process.argv[2];
process.stdout.on("error", (error) => {
	if (error.code === "EPIPE") process.exit(0);
	throw error;
});
const shorten = (value, limit = 240) => {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
};
const textParts = (content) => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
};
const stamp = (record) => record.timestamp ? `${record.timestamp} ` : "";

const input = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
for await (const line of input) {
	if (!line) continue;
	let record;
	try {
		record = JSON.parse(line);
	} catch {
		continue;
	}

	if (record.type === "session") {
		console.log(`session: ${record.id ?? "unknown"} (${record.cwd ?? "unknown cwd"})`);
		continue;
	}
	if (record.type === "message") {
		const message = record.message;
		if (!message || message.role === "system") continue;
		if (message.role === "toolResult") {
			const state = message.isError ? "ERROR" : "ok";
			console.log(`${stamp(record)}tool result: ${message.toolName ?? "unknown"} (${state}, ${message.durationMs ?? "?"} ms)`);
			continue;
		}
		const visibleText = shorten(textParts(message.content));
		if (visibleText) console.log(`${stamp(record)}${message.role}: ${visibleText}`);
		for (const part of Array.isArray(message.content) ? message.content : []) {
			if (part?.type !== "toolCall") continue;
			console.log(`${stamp(record)}tool call: ${part.name} ${shorten(JSON.stringify(part.arguments), 180)}`);
		}
		continue;
	}
	if (record.type === "toolResult") {
		const state = record.isError ? "ERROR" : "ok";
		console.log(`${stamp(record)}tool result: ${record.toolName ?? "unknown"} (${state}, ${record.durationMs ?? "?"} ms)`);
	}
}
NODE
