# subagent 来源与维护

> 真源：本仓库的 `extensions/subagent/`。部署副本在
> `~/.pi/agent/extensions/subagent/` 是产物，改动请先回仓库，再运行
> `bash scripts/sync-to-live.sh --apply`，然后在 Pi 里 `/reload`。

当前目录是重新实现的 Pi-native orchestration v1，不再是从 Pi
`examples/extensions/subagent/` 同步的一次性示例副本；旧的 `single` / `parallel` /
`chain` 参数协议与 `--mode json -p --no-session` 同步子进程模型已移除，不再作为契约。

## 运行时文件

| 文件 | 职责 |
|---|---|
| `index.ts` | 公开 Pi 工具 `subagent` / `subagent_apply`、参数 schema、Result Card 渲染、UI 审批交互与非上下文通知 |
| `client.ts` | 按 Pi agent directory 连接/启动本地 Supervisor、OS-local IPC 握手与请求 |
| `supervisor.mjs` | Supervisor 主循环：Task Scope/持久化、真实 Pi RPC Executor、session、工作区、审批、依赖、调度、恢复、保留与清理 |
| `config.mjs` | Pi agent directory 与经显式确认的项目级配置、调度/预算/模型/保留期、Role Profile 解析与配置审计 |
| `capabilities.mjs` | 内置 Capability Bundle、显式 Provider Registry、Descriptor、Capability Probe 与选择 |
| `recovery.mjs` | Recovery Evidence 持久化、进程/session/日志核验与原子写入 |
| `identity.mjs` | 协议与构建标识计算/握手校验 |
| `line.mjs` / `line.ts` | 共享的唯一 LF JSONL/RPC 行组装器实现与类型导出 |
| `status.mjs` | 共享状态表（terminal/live/keepalive/error/render 状态集合与颜色映射） |
| `SOURCE.md` | 本维护说明 |

## 测试与验证

在仓库根目录运行：

```bash
bash -n scripts/*.sh scripts/hooks/* tests/run.sh
bash scripts/check-pi-version.sh
bash tests/run.sh
```

测试通过公开 Pi 工具 seam 驱动真实 Supervisor、真实 Pi RPC、持久 session、真实 Git
worktree 与 staged artifact；模型与 Provider 使用确定性本地 fixture，不访问外部网络或
live 模型。`tests/v1-acceptance.test.ts` 组合代码与办公完整旅程；各 ticket 的场景测试
继续保留以覆盖边界条件。

## Pi 版本维护

当前支持的 Pi 版本固定在本仓库根目录的 `.pi-version`（1.10.0）。CI 读取该文件安装固定
版本并运行 `scripts/check-pi-version.sh` 与完整测试。升级 Pi 时：

1. 安装新版 Pi 并阅读 CLI/RPC/tool/session/extension API 变更。
2. 同步检查本目录对 Pi 的直接依赖：`index.ts` 的 ExtensionAPI/Type/StringEnum/Text，
   `client.ts` 的启动与握手，`supervisor.mjs` 的 RPC 参数/事件、session、工具 allowlist
   与 extension/skill 注入，以及 `capabilities.mjs` / `config.mjs` 的资源读取。
3. 更新真实 RPC 集成测试与相关场景测试，不建立旧版本兼容层。
4. 更新 `.pi-version` 与 `.github/workflows/check.yml`（若安装步骤需调整），运行完整检查
   后提交。

## 配置位置（不在本目录）

| 路径（`$PI_CODING_AGENT_DIR` 下） | 内容 |
|---|---|
| `agents/*.md` | Role Profile（frontmatter + 正文 system prompt） |
| `subagent/config.json` | 调度、超时、预算、模型与保留期配置（仅此主文件名） |
| `subagent/bundles.json` | 显式 Capability Bundle 与 Provider 定义（仅此主文件名） |
| `subagent-supervisor/config-audit.jsonl` | 项目级配置确认/拒绝/无效的审计记录 |
| `subagent-supervisor/project-config-trust.json` | 已确认项目配置路径与内容摘要的信任记录 |
| `models.json` | 本地模型 Provider 配置 |
| `subagent-supervisor/` | Supervisor-owned Task Scope 状态、session、日志、Recovery Evidence 与 Run Workspace |

项目级配置（`<project>/.pi/agents/*.md`、`<project>/.pi/subagent/bundles.json`、
`<project>/.pi/bundles.json` 及对应 `config.json`）只有经活跃 Pi UI 显式确认确切内容摘要后
才会生效，并记录审计；内容变化需重新确认，无效或未确认项目配置不会扩大子 agent 权限。
相对资源路径只锚定可信配置目录，不回退到项目 cwd。ambient Pi extensions、skills、MCP 或
PATH 程序也不会自动进入 Registry/child allowlist。

## 部署

```bash
bash scripts/sync-to-live.sh          # dry-run（exit 0 一致 / 2 有差异）
bash scripts/sync-to-live.sh --apply  # 备份、同步全部运行时文件并校验
bash scripts/check-drift.sh           # 一致性检查
```

旧的 `scripts/pull-upstream.sh` 已移除：上游示例仍是旧的一次性协议，覆盖本目录会破坏
Pi-native 实现。
