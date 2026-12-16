#!/usr/bin/env bash
# 跑 subagent 的完整测试（含真实 Supervisor / Pi RPC / 持久 session / Git worktree）。
#
# 扩展在 <agent-dir>/extensions 下，那里没有 node_modules，而 index.ts 会 import
# pi-agent-core / pi-ai 等。这里在临时目录搭一个 node_modules，把 extensions/ 与
# tests/ 拷进去再跑 node --test。测试使用本地确定性模型 fixture，不访问外部网络。
#
#   bash tests/run.sh

set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(dirname "$here")"

is_pi_package() {
	[ -f "$1/package.json" ] && grep -q '"name": "@earendil-works/pi-coding-agent"' "$1/package.json"
}

find_pi_package() {
	if [ -n "${PI_PACKAGE_DIR:-}" ] && is_pi_package "$PI_PACKAGE_DIR"; then
		printf '%s\n' "$PI_PACKAGE_DIR"
		return 0
	fi

	local bin target real dir candidate
	bin="$(command -v pi 2>/dev/null || true)"
	[ -n "$bin" ] || return 1

	# pnpm 的全局 shim 在尾部留下真正 CLI 的路径。保留这个路径而不
	# readlink：同级 .pnpm/node_modules 才是运行时依赖所在的位置。
	target="$(grep -E '^# cmd-shim-target=' "$bin" 2>/dev/null | tail -n 1 | cut -d= -f2-)"
	if [ -n "$target" ]; then
		candidate="$(dirname "$(dirname "$(dirname "$target")")")"
		if is_pi_package "$candidate"; then
			printf '%s\n' "$candidate"
			return 0
		fi
	fi

	# npm、独立二进制和旧版安装仍使用这些传统位置。
	real="$(readlink -f "$bin" 2>/dev/null || true)"
	dir="$(dirname "$real")"
	for candidate in \
		"$(dirname "$(dirname "$dir")")" \
		"$dir/.." \
		"$dir/../libexec/lib/node_modules/@earendil-works/pi-coding-agent" \
		"$dir/../lib/node_modules/@earendil-works/pi-coding-agent" \
		"$dir/../libexec/node_modules/@earendil-works/pi-coding-agent"; do
		if is_pi_package "$candidate"; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done

	return 1
}

find_runtime_node_modules() {
	local package_dir="$1" candidate
	for candidate in \
		"$package_dir/node_modules" \
		"$(dirname "$(dirname "$package_dir")")/.pnpm/node_modules"; do
		if [ -d "$candidate/@earendil-works/pi-agent-core" ] && \
			[ -d "$candidate/@earendil-works/pi-ai" ] && \
			[ -d "$candidate/@earendil-works/pi-tui" ] && \
			[ -d "$candidate/typebox" ]; then
			printf '%s\n' "$candidate"
			return 0
		fi
	done
	return 1
}

pkg="$(find_pi_package || true)"
if [ -z "$pkg" ]; then
	echo "找不到 @earendil-works/pi-coding-agent；请设置 PI_PACKAGE_DIR 指向该包目录。" >&2
	exit 1
fi
runtime_modules="$(find_runtime_node_modules "$pkg" || true)"
if [ -z "$runtime_modules" ]; then
	echo "找不到 pi 的运行时依赖；请设置 PI_PACKAGE_DIR 指向带 node_modules 的 pi 包目录。" >&2
	exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# 全局 pnpm 将 pi 包本身与其扁平依赖放在不同目录；复制包到临时目录，
# 再把其 node_modules 指向运行时依赖，令 ESM 的包内解析保持一致。
runtime_pkg="$tmp/pi-coding-agent"
mkdir -p "$runtime_pkg"
cp -a "$pkg/." "$runtime_pkg/"
rm -rf "$runtime_pkg/node_modules"
ln -s "$runtime_modules" "$runtime_pkg/node_modules"

mkdir -p "$tmp/node_modules/@earendil-works"
ln -s "$runtime_pkg" "$tmp/node_modules/@earendil-works/pi-coding-agent"
ln -s "$runtime_modules/@earendil-works/pi-agent-core" "$tmp/node_modules/@earendil-works/pi-agent-core"
ln -s "$runtime_modules/@earendil-works/pi-ai" "$tmp/node_modules/@earendil-works/pi-ai"
ln -s "$runtime_modules/@earendil-works/pi-tui" "$tmp/node_modules/@earendil-works/pi-tui"
ln -s "$runtime_modules/typebox" "$tmp/node_modules/typebox"

cp -r "$root/extensions" "$tmp/extensions"
cp -r "$root/tests" "$tmp/tests"

echo "pi 包目录: $pkg"
# 测试文件各自启动真实 Supervisor/Pi RPC；串行执行避免多个 fixture 争抢导致时间敏感用例抖动。
# Optional arguments run specific copied test files, e.g. bash tests/run.sh tests/extension.test.ts
if [ "$#" -gt 0 ]; then
	args=()
	for arg in "$@"; do
		args+=("$tmp/${arg#./}")
	done
	node --test --test-concurrency=1 "${args[@]}"
else
	node --test --test-concurrency=1 "$tmp/tests/"
fi
