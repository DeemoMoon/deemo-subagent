#!/usr/bin/env bash
# 跑 subagent 的单测。
#
# 和 web-tools 一样：扩展在 <agent-dir>/extensions 下，那里没有 node_modules，
# 而 index.ts 会 import pi-agent-core / pi-ai 等。这里在临时目录搭一个只有
# 符号链接的 node_modules，把 extensions/ 与 tests/ 拷进去再跑 node --test。
#
#   bash tests/run.sh
#
# 只读：不改 ~/.pi/agent 下任何文件；不 spawn 子进程；不访问网络。

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"

find_pi_package() {
	if [ -n "${PI_PACKAGE_DIR:-}" ] && [ -d "$PI_PACKAGE_DIR" ]; then
		printf '%s\n' "$PI_PACKAGE_DIR"
		return 0
	fi

	local bin real dir base
	bin="$(command -v pi 2>/dev/null || true)"
	if [ -n "$bin" ]; then
		real="$(readlink -f "$bin" 2>/dev/null || true)"
		dir="$(dirname "$real")"
		for candidate in \
			"$dir/.." \
			"$dir/../libexec/lib/node_modules/@earendil-works/pi-coding-agent" \
			"$dir/../lib/node_modules/@earendil-works/pi-coding-agent" \
			"$dir/../libexec/node_modules/@earendil-works/pi-coding-agent"; do
			if [ -f "$candidate/package.json" ] && grep -q '"name": "@earendil-works/pi-coding-agent"' "$candidate/package.json"; then
				(cd "$candidate" && pwd)
				return 0
			fi
		done
	fi

	return 1
}

pkg="$(find_pi_package || true)"
if [ -z "$pkg" ]; then
	echo "找不到 @earendil-works/pi-coding-agent；请设置 PI_PACKAGE_DIR 指向该包目录。" >&2
	exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$tmp/node_modules/@earendil-works"
ln -s "$pkg" "$tmp/node_modules/@earendil-works/pi-coding-agent"
# index.ts / agents.ts 直接 import 的兄弟包（pi 自带的那几个）
for dep in pi-agent-core pi-ai pi-tui typebox; do
	src_dir="$pkg/node_modules/$dep"
	[ -d "$src_dir" ] || src_dir="$pkg/node_modules/@earendil-works/$dep"
	if [ -d "$src_dir" ]; then
		if [ "$dep" = "typebox" ]; then
			ln -s "$src_dir" "$tmp/node_modules/$dep"
		else
			ln -s "$src_dir" "$tmp/node_modules/@earendil-works/$dep"
		fi
	else
		echo "在 $pkg 下找不到依赖 $dep" >&2
		exit 1
	fi
done

cp -r "$root/extensions" "$tmp/extensions"
cp -r "$root/tests" "$tmp/tests"

echo "pi 包目录: $pkg"
node --test "$tmp/tests/"
