#!/usr/bin/env bash
# 检查当前安装的 Pi 是否与仓库固定的 `.pi-version` 一致。
#
# 本扩展直接适配当前 Pi 版本，不做旧版本兼容。Pi 升级时必须同步检查扩展
# 对 Pi API/RPC/session/tool policy 的使用、更新真实 Pi RPC 集成测试，再更新
# `.pi-version` 与 CI。这个脚本让版本漂移在 CI 或本机立刻显性失败。
#
#   bash scripts/check-pi-version.sh

set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
expected_file="$repo/.pi-version"

if [ ! -f "$expected_file" ]; then
	echo "缺少 .pi-version；请写入当前支持的 Pi 版本。" >&2
	exit 1
fi
expected="$(tr -d '[:space:]' < "$expected_file")"
if [ -z "$expected" ]; then
	echo ".pi-version 为空；请写入当前支持的 Pi 版本。" >&2
	exit 1
fi

version_from_pi() {
	local raw
	raw="$("$1" --version 2>/dev/null || true)"
	printf '%s\n' "$raw" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n 1 || true
}

bin="$(command -v pi 2>/dev/null || true)"
if [ -z "$bin" ]; then
	echo "找不到 pi 可执行文件；请安装 @earendil-works/pi-coding-agent@${expected}。" >&2
	exit 1
fi
installed="$(version_from_pi "$bin")"
if [ -z "$installed" ]; then
	echo "无法从 '$bin --version' 读取 Pi 版本。" >&2
	exit 1
fi

package_version=""
package_dir=""
if [ -n "${PI_PACKAGE_DIR:-}" ] && [ -f "$PI_PACKAGE_DIR/package.json" ]; then
	package_dir="$PI_PACKAGE_DIR"
else
	target="$(grep -E '^# cmd-shim-target=' "$bin" 2>/dev/null | tail -n 1 | cut -d= -f2- || true)"
	if [ -n "$target" ]; then
		candidate="$(dirname "$(dirname "$(dirname "$target")")")"
		if [ -f "$candidate/package.json" ] && grep -q '"name": "@earendil-works/pi-coding-agent"' "$candidate/package.json"; then
			package_dir="$candidate"
		fi
	fi
	if [ -z "$package_dir" ]; then
		real="$(readlink -f "$bin" 2>/dev/null || true)"
		dir="$(dirname "$real")"
		for candidate in \
			"$dir/.." \
			"$(dirname "$(dirname "$dir")")" \
			"$dir/../libexec/lib/node_modules/@earendil-works/pi-coding-agent" \
			"$dir/../lib/node_modules/@earendil-works/pi-coding-agent" \
			"$dir/../libexec/node_modules/@earendil-works/pi-coding-agent"; do
			if [ -f "$candidate/package.json" ] && grep -q '"name": "@earendil-works/pi-coding-agent"' "$candidate/package.json"; then
				package_dir="$candidate"
				break
			fi
		done
	fi
fi
if [ -n "$package_dir" ] && [ -f "$package_dir/package.json" ]; then
	package_version="$(node -e 'const fs=require("node:fs"); const p=process.argv[1]; process.stdout.write(String(JSON.parse(fs.readFileSync(p,"utf8")).version||""));' "$package_dir/package.json")"
fi

if [ "$installed" != "$expected" ] || { [ -n "$package_version" ] && [ "$package_version" != "$expected" ]; }; then
	echo "Pi 版本与 .pi-version 不一致：" >&2
	echo "  期望 (.pi-version): $expected" >&2
	echo "  pi --version:       $installed" >&2
	if [ -n "$package_version" ]; then
		echo "  package.json:       $package_version" >&2
	fi
	echo >&2
	echo "Pi 升级同步清单：" >&2
	echo "  1. 阅读新版本 Pi 的 CLI/RPC/tool/session/extension API 变更。" >&2
	echo "  2. 检查并更新 extensions/subagent/（index.ts、client.ts、supervisor.mjs、capabilities.mjs、config.mjs）。" >&2
	echo "  3. 检查并更新真实 RPC 集成测试（尤其 tests/pi-rpc-tracer.test.ts、tests/v1-acceptance.test.ts）。" >&2
	echo "  4. 运行 bash tests/run.sh 与 shell 检查。" >&2
	echo "  5. 更新 .pi-version 与 CI 固定版本，再提交。" >&2
	exit 1
fi

echo "✅ Pi 版本匹配 .pi-version：$expected${package_dir:+ ($package_dir)}"
