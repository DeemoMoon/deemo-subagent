#!/usr/bin/env bash
# 检查「仓库」与「部署目录」是否一致。
#
#   bash scripts/check-drift.sh      # 一致 → exit 0；不一致 → exit 1 并列出差异
#
# 只读，不写任何文件。

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
target="$agent/extensions/subagent"

if [ ! -d "$target" ]; then
	echo "部署目录不存在：$target" >&2
	exit 1
fi

files=(index.ts client.ts line.ts line.mjs config.mjs capabilities.mjs identity.mjs recovery.mjs supervisor.mjs status.mjs SOURCE.md)
drift=0

declare -A expected=()
for rel in "${files[@]}"; do
	expected["$rel"]=1
	src="$repo/extensions/subagent/$rel"
	dst="$target/$rel"
	if [ ! -f "$dst" ]; then
		echo "缺失: $rel（线上没有）"
		drift=1
	elif ! cmp -s "$src" "$dst"; then
		lines="$(diff "$dst" "$src" 2>/dev/null | grep -c '^[<>]' || true)"
		echo "不一致: $rel（${lines:-?} 行）"
		drift=1
	fi
done

while IFS= read -r dst; do
	rel="${dst#"$target"/}"
	[ -n "${expected[$rel]:-}" ] && continue
	[ "$rel" = ".deployed-from" ] && continue
	echo "线上多余: $rel"
	drift=1
done < <(find "$target" -maxdepth 1 -type f 2>/dev/null | sort)

if [ "$drift" -eq 0 ]; then
	echo "✅ 仓库与部署目录一致"
	exit 0
fi

echo
echo "线上是部署产物，改动请先回仓库，再 bash scripts/sync-to-live.sh --apply" >&2
exit 1
