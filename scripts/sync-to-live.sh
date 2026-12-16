#!/usr/bin/env bash
# 把仓库里的 subagent 扩展同步到本机 pi 的扩展目录。
#
#   部署目录（<agent>/extensions/subagent）是**产物**，改动一律先回仓库。
#   仓库 → 部署是单向的；这个脚本只负责下行。
#
# 用法：
#   bash scripts/sync-to-live.sh                  # 默认 dry-run，只报告差异
#   bash scripts/sync-to-live.sh --apply          # 真正同步（先备份线上）
#   bash scripts/sync-to-live.sh --apply --force  # 文件一致时也重新同步
#
# 默认 dry-run 不写文件：0=无需同步，2=发现差异或指定了 --force。
# 实际同步时，若部署目录已有 index.ts，先打包到 backups/；
# 同步后逐文件 cmp 校验，并写 .deployed-from（commit + 时间 + md5）。

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
agent="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
target="$agent/extensions/subagent"
backup_dir="$repo/backups"

apply=0
force=0
for arg in "$@"; do
	case "$arg" in
		--apply) apply=1 ;;
		--force) force=1 ;;
		--dry-run) apply=0 ;;
		-h|--help) awk 'NR == 1 { next } !/^#/ { exit } { sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"; exit 0 ;;
		*) echo "未知参数：$arg（可用：--apply / --force / --dry-run）" >&2; exit 64 ;;
	esac
done

# 与 check-drift.sh 共用部署文件清单。
source "$(dirname "${BASH_SOURCE[0]}")/runtime-files.sh"

commit="$(git -C "$repo" rev-parse --short HEAD 2>/dev/null || echo unknown)"
dirty=""
if ! git -C "$repo" diff --quiet HEAD -- extensions 2>/dev/null; then
	dirty=" (工作区 extensions/ 有未提交改动)"
fi

echo "仓库: $repo @ $commit$dirty"
echo "线上: $target"
echo

drift=()
for rel in "${files[@]}"; do
	src="$repo/extensions/subagent/$rel"
	dst="$target/$rel"
	if [ ! -f "$dst" ]; then
		drift+=("$rel (线上缺失)")
	elif ! cmp -s "$src" "$dst"; then
		# diff 发现差异时退出码是 1，配合 pipefail + set -e 会杀掉脚本
		lines="$(diff "$dst" "$src" 2>/dev/null | grep -c '^[<>]' || true)"
		drift+=("$rel (${lines:-?} 行差异)")
	fi
done
while IFS= read -r dst; do
	rel="${dst#"$target"/}"
	[ "$rel" = ".deployed-from" ] && continue
	found=0
	for expected in "${files[@]}"; do
		[ "$rel" = "$expected" ] && found=1
	done
	[ "$found" -eq 0 ] && drift+=("$rel (线上多余，同步时删除)")
done < <(find "$target" -maxdepth 1 -type f 2>/dev/null | sort)

if [ "${#drift[@]}" -eq 0 ] && [ "$force" -eq 0 ]; then
	echo "✅ 线上与仓库一致，无需同步"
	exit 0
fi

if [ "$apply" -eq 0 ]; then
	echo "⚠️  发现 ${#drift[@]} 处差异（dry-run，未写入）："
	printf '   - %s\n' "${drift[@]}"
	echo
	echo "要真正同步：bash scripts/sync-to-live.sh --apply"
	exit 2
fi

mkdir -p "$backup_dir"
stamp="$(date +%Y%m%d-%H%M%S)"
backup="$backup_dir/subagent.live-$stamp.tgz"
if [ -f "$target/index.ts" ]; then
	tar -czf "$backup" -C "$agent/extensions" subagent
	echo "已备份线上 → $backup"
fi

mkdir -p "$target"
# 清空部署目录顶层的普通文件，保留 .deployed-from 直到校验通过。
find "$target" -maxdepth 1 -type f ! -name '.deployed-from' -delete
for rel in "${files[@]}"; do
	cp "$repo/extensions/subagent/$rel" "$target/$rel"
done

fail=0
for rel in "${files[@]}"; do
	if ! cmp -s "$repo/extensions/subagent/$rel" "$target/$rel"; then
		echo "❌ 校验失败：$rel" >&2
		fail=1
	fi
done
if [ "$fail" -ne 0 ]; then
	echo "同步后校验失败，可用备份回滚：$backup" >&2
	exit 1
fi

{
	echo "from=$repo"
	echo "commit=$commit"
	echo "synced_at=$(date -Iseconds)"
	for rel in "${files[@]}"; do
		printf '%s  %s\n' "$(md5sum "$target/$rel" | cut -d' ' -f1)" "$rel"
	done
} > "$target/.deployed-from"

echo "✅ 已同步 ${#files[@]} 个文件并校验通过；标记写入 $target/.deployed-from"
echo "   在 pi 里执行 /reload 生效。"
echo
echo "提示：前台版不会接管或清理旧 Supervisor 的任务数据。若从旧版升级，部署前应先结束仍在运行的旧任务。"
