#!/usr/bin/env bash
# 从 pi 自带示例拉取上游 subagent 扩展，覆盖本仓库的 extensions/subagent/。
#
#   bash scripts/pull-upstream.sh --dry-run   # 只看上游版本和差异（默认）
#   bash scripts/pull-upstream.sh --apply
#
# 拉完必须做的事（本仓库的本地改动不在上游里）：
#   1. 检查 extensions/subagent/{index.ts,agents.ts} 顶部的"真源"注释是否还在
#   2. bash tests/run.sh
#   3. 看 SOURCE.md 的"本地改动"一节是否仍然成立
#
# agent 角色定义（<agent>/agents/*.md）与提示模板不在本仓库，按需手动从
# 上游 examples/extensions/subagent/{agents,prompts}/ 复制。

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
apply=0
for arg in "$@"; do
	case "$arg" in
		--apply) apply=1 ;;
		--dry-run) apply=0 ;;
		-h|--help) sed -n '2,14p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
		*) echo "未知参数：$arg" >&2; exit 64 ;;
	esac
done

bin="$(command -v pi 2>/dev/null || true)"
[ -n "$bin" ] || { echo "找不到 pi 可执行文件" >&2; exit 1; }
real="$(readlink -f "$bin")"
base="$(dirname "$real")"
src=""
for candidate in \
	"$base/../libexec/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent" \
	"$base/../lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent"; do
	[ -d "$candidate" ] && src="$candidate" && break
done
[ -n "$src" ] || { echo "找不到上游 examples/extensions/subagent（pi 装在哪？）" >&2; exit 1; }

echo "上游: $src"
echo "本地: $repo/extensions/subagent"
echo

for rel in index.ts agents.ts; do
	if ! cmp -s "$src/$rel" "$repo/extensions/subagent/$rel"; then
		echo "有差异: $rel（$(diff "$repo/extensions/subagent/$rel" "$src/$rel" | grep -c '^[<>]' || true) 行）"
	fi
done

if [ "$apply" -eq 0 ]; then
	echo
	echo "dry-run：未写入。要拉取：bash scripts/pull-upstream.sh --apply"
	exit 0
fi

for rel in index.ts agents.ts; do
	cp "$src/$rel" "$repo/extensions/subagent/$rel"
done
echo
echo "✅ 已覆盖 index.ts / agents.ts"
echo "   接下来：补回顶部'真源'注释 → bash tests/run.sh → 更新 SOURCE.md（版本号/本地改动）→ 提交 → sync-to-live.sh --apply"
