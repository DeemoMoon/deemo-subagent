# subagent（Pi-native orchestration v1）

给 [pi](https://pi.dev) 的 Pi-native 子 agent 编排扩展。它通过两个公开 Pi 工具
`subagent` 与 `subagent_apply`，把有边界的 **Delegated Task** 交给独立上下文的
**Executor** 执行；任务由按 Pi agent directory 隔离的本地 **Subagent Supervisor**
持久化，父 Pi 会话关闭后仍可查询、等待、暂停、取消与恢复。

当前实现直接适配 Pi **1.10.0**（固定在 [`.pi-version`](.pi-version)），不保留旧一次性
`single` / `parallel` / `chain` 参数协议或旧同步返回契约。

## 核心设计

- **Subagent Supervisor**：按 Pi agent directory 按需启动，通过 OS-local Unix socket
  与扩展通信，不监听网络端口；空闲 30 分钟后退出。任务状态、session、日志、
  Recovery Evidence、worktree / staged artifact 引用和审批记录都保存在该 agent
  directory 下的 Supervisor-owned storage，不写入项目工作区。
- **Executor**：每个 **Task Run** 由真实 Pi RPC child process 执行，并拥有独立、持久
  的 Pi session。`pause` 中止当前 turn、确认 session 落盘后关闭 RPC 进程并进入
  `suspended`；`resume` 用新进程打开同一 session 与同一 **Run Workspace**，不创建新 Run。
- **Task Scope**：由 Pi agent directory 与 workspace identity 组成；同 Scope 的多个父
  会话共享任务控制，跨 Scope 不可见、不可控制；所有控制动作记录来源 session。
- **状态机**：`queued`、`running`、`awaiting-approval`、`suspended`、`completed`、
  `complete-with-limitations`、`blocked`、`failed`、`cancelled`、`timed-out`、`orphaned`。
  `cancelled`、`timed-out`、`failed`、`blocked`、`completed` 等终态不可 `resume`，默认不自动重试。
- **隔离工作区**：代码 Role Profile 使用从 **Base State** 建立的 Git worktree 与分支，
  implementer 只产生候选 commit；办公 `author` / `analyst` 使用独立 staged artifact
  directory。失败、取消或未交付的 Run Workspace 保留到显式 `cleanup` 或保留期结束。
- **能力与 Provider**：Executor 不继承 ambient Pi extensions、skills、MCP、项目上下文
  或 PATH 程序。内置逻辑 Bundle 为 `code-read`、`code-change`、`research`、
  `local-artifacts`；`Provider Descriptor`、`Capability Probe` 与 `Provider Registry`
  由 Supervisor 构造。缺 Provider 在创建 Run 前 `blocked`；多候选必须显式选择，单候选可
  自动选择并记录；Run 创建后 Provider 固定，只注入被选中 Provider 声明的工具/资源。
  Result Card 使用 `providerView` 字段呈现 Provider 的 descriptor、probe 与可用性，
  不把视图本身称为 Provider Descriptor。
- **配置信任**：用户级配置来自 Pi agent directory；项目级 Role Profile / Bundle 只有在
  活跃 Pi UI 中明确确认内容摘要后才生效，并写入审计；未确认、内容变化或无效的项目配置
  不会扩大能力，相对资源路径只锚定可信配置目录，绝不回退到项目 cwd。
- **权限与审批**：Side Effect 分为 `read`、`isolated-write`、`controlled-delivery`、
  `external-action`。前两者无需逐文件审批；后两者只能在活跃 Pi UI 中由用户确认后，由
  Supervisor 内部生成并立即消费单次 **Approval Token**。Token 不返回给模型、不可伪造或
  重放；无 UI、拒绝或等待中时动作保持 `awaiting-approval`。
- **代码交付与审查**：父 agent 必须显式发起独立 reviewer Task Run（`action: "review"`），
  审查绑定确切 commit identity、Base State 范围、diff digest 与验证证据，形成
  **Reviewed Commit**。`subagent_apply integrate` 只接受该 Reviewed Commit；目标分支或
  Base State 漂移、脏工作树、冲突时 `blocked`，不自动 rebase、merge、解决冲突或强推。
- **办公交付与验证**：**Result Validator** 独立检查 Staged Artifact 的存在性、摘要、
  可解析性与声明不变量；关键失败 `blocked`，非关键限制明确记录后才允许
  `complete-with-limitations`。`subagent_apply promote` 检查 Base State 漂移，目标变化时先
  `blocked` 并展示差异，重新确认后才覆盖。
- **依赖、调度、恢复与保留**：`dependsOn` 只在成功的上游上放行，下游收到结构化 Result
  Card、验证证据与显式 artifact/commit 引用，不接收上游完整 stdout/日志。默认每 workspace
  4 个、每 Supervisor 8 个运行中 Executor，同 workspace FIFO、多 workspace 轮转；
  `suspended` / `awaiting-approval` 不占名额。Supervisor 重启只继续观察 Recovery
  Evidence 相互核验成功的 running Run，否则 `orphaned` 且不自动重跑。详细日志默认保留
  14 天，可 `pin`、`cleanup` 或 `summary-only`；清理不删除已 Promotion / Integration 的目标。

## 工具接口

### `subagent`

| `action` | 说明 |
|---|---|
| `providers` | 列出 Capability Bundle、Role Profile、Provider Registry 与 Probe 结果 |
| `run` | 创建 Task Run 并等待至终态；审批场景在 UI 确认后继续 |
| `start` | 创建后台 Task Run，立即返回稳定 `taskId` / `runId` |
| `review` | 为完成的 implementer 候选 commit 显式创建独立 reviewer Task Run |
| `status` | 读取 Result Card，不改变任务 |
| `await` | 等待终态；`timeoutMs` 超时只返回当前状态，不取消任务 |
| `list` | 列出当前 Task Scope 内任务 |
| `pause` | 对 running Run 确认 session 保存后进入 `suspended` |
| `resume` | 对 suspended Run 用新 RPC 进程打开同一 session 与 Run Workspace |
| `cancel` | 先正常终止，宽限期（默认 5 秒）后终止整个进程组，进入终态 `cancelled` |
| `pin` / `unpin` | 保护 / 取消保护任务不被自动保留期清理 |
| `summary-only` | 仅保留状态与最终摘要，删除详细日志、session、Run Workspace 与详细输入 |

结果统一为 **Result Card**：Task/Run ID、状态、角色、Provider 与 `providerView`、模型、
工作区引用（包括 `workspace.sessionFile`）、仅含显式 artifact/commit 句柄的
`result.references`、候选/Reviewed Commit 或 Staged Artifact 产物、验证证据、限制、下一步、
审计与时间戳。`sessionFile` 只属于工作区详情，不会出现在依赖引用里。

公开参数契约以 schema 为准，不提供旧别名：`action`、`role`、`task`、`target`、
`resultContract`、`invariants`、`model`、`depth`、`parentTaskId`、`parentRunId`、
`taskId`、`runId`、`commit`、`reviewScope`、`provider`、`capability`、
`capabilities`、`bundle`、`dependsOn`、`references`、`timeoutMs`、`pin`、
`summaryOnly`、`retentionDays`、`retentionMs`。`status`/`list`/`await` 是只读操作：
只追加轻量 read audit，不改写 `task.json`，也不触发过期清理；保留期 sweep 在启动、
任务终态与变更动作等事件上运行，并有低频率后台检查。

### `subagent_apply`

| `action` | 说明 |
|---|---|
| `promote` | 经审批与 Base State 检查，将 validated Staged Artifact 交付到声明目标 |
| `integrate` | 经审批与 Base State / 干净工作树 / 冲突检查，将 Reviewed Commit 应用到目标分支 |
| `cleanup` | 经审批确认后清理 Supervisor-owned 日志、session、Run Workspace 与 Staged Artifact |

`subagent_apply` 不会暴露给普通 child Role Profile（除非 Role Profile 显式允许），模型也不能
传入 `approvalToken`。

## 角色、Bundle 与配置

内置 Role Profile：`scout`、`planner`、`reviewer`、`implementer`、`researcher`、`author`、
`analyst`。它们声明工作契约与默认 Bundle，不写死具体工具或 Provider。

配置来自内置定义、Pi agent directory，以及**经显式确认并审计**的项目级
`.pi` 配置；项目文件不能静默扩大子 agent 权限：

- `$PI_CODING_AGENT_DIR/agents/*.md`：Pi Agent Markdown Role Profile（frontmatter 支持
  `name`、`description`、`bundle` / `bundles`、`capabilities`、`tools` / `allowedTools`、
  `defaultModel` / `allowedModels`、`maxDelegationDepth`、`allowSubagent`、
  `allowedSubagents`、`allowSubagentApply`、`workspaceStrategy`、
  `allowedWorkspaceStrategies`、`allowedResultContracts`、`maxSideEffect`，正文作为
  system prompt）。Role Profile 会在创建 Run 前校验这些字段，并强制 `allowedSubagents`、
  Authority Policy/Side Effect 上限、允许的 Result Contract 与 Workspace Strategy。
- `$PI_CODING_AGENT_DIR/subagent/config.json`：调度（`scheduling.maxRunningPerWorkspace`、
  `maxRunningPerSupervisor`、`maxDelegationDepth`）、默认值
  （`defaults.timeoutMs`、`maxTimeoutMs`、`summaryMaxChars`）、预算
  （`budget.maxTokens`、`maxCost`、`maxTurns`）、模型（`models.allowedModels`、
  `defaultModel`、`maxCost`）、保留期（`retention.days`、`retentionMs`、
  `maxRetentionDays`）与 `roles`。不再读取其他推测性文件名或别名。
- `$PI_CODING_AGENT_DIR/subagent/bundles.json`：显式 Capability Bundle / Provider 定义；
  Provider 可声明 `tools`、`extensions`、`skills`、`inputResources`、`sideEffect`、
  `qualityConstraints`、`validation`、`network`、`credentials`、`cost` 与 `probe`。
  相对资源路径只相对于该配置目录解析；项目 cwd 永不作为回退。
- `$PI_CODING_AGENT_DIR/models.json`：本地 Pi 模型 Provider 配置（测试使用本地
  OpenAI-compatible 模型 fixture）。
- 项目级配置（`<project>/.pi/agents/*.md`、`<project>/.pi/subagent/bundles.json`、
  `<project>/.pi/bundles.json` 及对应的 `config.json`）：首次使用时必须在活跃 Pi UI 中
  确认确切内容摘要；确认/拒绝/无效内容都写入 agentDir 下
  `subagent-supervisor/config-audit.jsonl`。内容变化后需重新确认，未确认或无效文件不会
  进入 Registry / Role Profile / child allowlist。

默认值：

| 项 | 默认 |
|---|---|
| 每 workspace 运行中 Executor | 4（同 workspace FIFO） |
| 每 Supervisor 运行中 Executor | 8（多 workspace 轮转） |
| 最大委派深度 | 1（显式最多 2） |
| Run 超时 | 90 秒 |
| 结果摘要上限 | 50,000 字符 |
| 详细日志保留期 | 14 天 |

示例 `config.json`：

```json
{
  "scheduling": {
    "maxRunningPerWorkspace": 4,
    "maxRunningPerSupervisor": 8,
    "maxDelegationDepth": 1
  },
  "defaults": {
    "timeoutMs": 90000,
    "summaryMaxChars": 50000
  },
  "budget": {
    "maxTokens": 50000,
    "maxCost": 1.0,
    "maxTurns": 20
  },
  "models": {
    "allowedModels": ["testfixture/tracer-model"],
    "defaultModel": "testfixture/tracer-model"
  },
  "retention": {
    "days": 14
  }
}
```

优先级统一为：环境变量覆盖 > agentDir 配置 > 默认值。支持的环境变量：

- 运行边界：`PI_SUBAGENT_RUN_TIMEOUT_MS`、`PI_SUBAGENT_CANCEL_GRACE_MS`、
  `PI_SUBAGENT_IDLE_TIMEOUT_MS`、`PI_SUBAGENT_BACKGROUND_WAIT_MS`。
- 保留期：`PI_SUBAGENT_RETENTION_DAYS`、`PI_SUBAGENT_RETENTION_MS`。每任务
  `retentionDays` / `retentionMs` 显式覆盖优先于配置默认值，并受 `maxRetentionDays`
  上限约束。
- 审批：待审批请求不设过期时间，跨父会话保持 pending 直到确认、拒绝或取消；
  `PI_SUBAGENT_APPROVAL_TOKEN_TTL_MS` 只控制用户确认后 Supervisor 内部单次 Token 的
  短暂有效期（Token 在确认时生成并在副作用边界立即消费）。
- 测试/升级/子进程集成：`PI_SUBAGENT_PROTOCOL_VERSION`、`PI_SUBAGENT_BUILD_ID`、
  `PI_SUBAGENT_PI_BIN`、`PI_SUBAGENT_PI_ENTRY`、`PI_SUBAGENT_NODE_BIN`、
  `PI_SUBAGENT_DELEGATION_DEPTH`、`PI_SUBAGENT_TASK_ID`、`PI_CODING_AGENT_DIR`，
  以及测试/版本脚本使用的 `PI_PACKAGE_DIR`。
这些配置只调整边界，不改变产品语义。

## 测试

```bash
bash tests/run.sh
```

测试在临时目录中装配当前 Pi runtime，使用确定性本地测试模型/Provider fixture；**不访问
外部网络、不使用 live 模型**，也不读写真实 `~/.pi/agent` 或项目工作区。测试通过公开
`subagent` / `subagent_apply` 工具边界驱动真实 Supervisor、真实 Pi RPC、本地 IPC、持久
session、Git worktree 与 staged artifact。测试串行运行，完整套件约数分钟。

| 文件 | 覆盖 |
|---|---|
| `tests/v1-acceptance.test.ts` | 组合代码与办公完整旅程：生命周期、审批、worktree/review/integration、staged artifact/promotion、依赖、调度、恢复与保留 |
| `tests/pi-rpc-tracer.test.ts` | 公开工具 → Supervisor → Pi RPC → 持久 session；显式只读工具与 ambient 排除 |
| `tests/background-task-control.test.ts` | start/status/await/list、跨会话、Task Scope、非上下文通知、持久化 |
| `tests/capability-bundles-provider-registry.test.ts` | 显式 Bundle、Provider Descriptor/Probe/选择、工具注入与 ambient 排除 |
| `tests/lifecycle-control.test.ts` | pause/resume/cancel/timeout、进程组终止、终态与不自动重试 |
| `tests/approval-policy-token.test.ts` | Side Effect 级别、无 UI 等待、UI 确认、单次内部 Token、external-action 门 |
| `tests/office-artifact-promotion.test.ts` | staged artifact、Result Validator、漂移与重新确认、限制与 Promotion |
| `tests/code-workspace-review.test.ts` | 独立工作区/分支、候选 commit、独立 review 与 Reviewed Commit 绑定 |
| `tests/integration.test.ts` | Approval-gated Integration、漂移/脏树/冲突阻断 |
| `tests/task-dependencies.test.ts` | dependsOn、结构化引用、失败阻断与重做 |
| `tests/scheduling-budgets.test.ts` | 并发上限、FIFO、轮转、深度、模型/预算约束 |
| `tests/supervisor-recovery-upgrade.test.ts` | Recovery Evidence、orphaned、协议/构建握手与活动任务保护 |
| `tests/retention-privacy-cleanup.test.ts` | 存储权限、14 天保留期、pin、summary-only、cleanup 与交付目标边界 |
| `tests/extension.test.ts` | 两个公开工具的注册/schema/渲染、RPC 行组装器 |
| `tests/review-fixes.test.ts` | 审查修复回归：项目配置确认/审计、Role 约束、只读 status/list、审批 TTL/认证/单次消费、审查 fail-closed、idle、长任务通知、build id |
| `tests/support/harness.ts` | 确定性模型 fixture、扩展装配、session context 与 Supervisor 清理共享辅助 |

shell 语法与当前 Pi 路径检查：

```bash
bash -n scripts/*.sh scripts/hooks/* tests/run.sh
bash scripts/check-pi-version.sh
```

CI（`.github/workflows/check.yml`）读取 `.pi-version` 安装固定 Pi 版本，执行 shell 检查、
版本检查和上述完整测试。

## Pi 版本升级流程

本仓库不做多版本兼容矩阵；每次 Pi 升级都同步更新扩展、集成测试与文档：

1. 安装新版本 Pi，阅读其 CLI/RPC/tool/session/extension API 变更。
2. 检查 `extensions/subagent/` 中直接依赖 Pi 的部分：`index.ts`（ExtensionAPI / tool
   schema / UI）、`client.ts`（Supervisor 启动与协议握手）、`supervisor.mjs`（Pi RPC
   参数与事件、session 持久化、工具 allowlist 与 extension 注入）、`capabilities.mjs`
   与 `config.mjs`。
3. 更新真实 RPC 集成测试（尤其 `tests/pi-rpc-tracer.test.ts`、
   `tests/v1-acceptance.test.ts`）与相关场景测试。
4. 更新 `.pi-version`，运行：
   ```bash
   bash scripts/check-pi-version.sh
   bash -n scripts/*.sh scripts/hooks/* tests/run.sh
   bash tests/run.sh
   ```
5. 提交扩展、测试、`.pi-version` 与 CI/文档更新；不要保留旧协议兼容分支。

## 部署与维护脚本

仓库是唯一真源；本机部署目录 `~/.pi/agent/extensions/subagent/` 是产物：

```bash
bash scripts/sync-to-live.sh          # dry-run：一致 exit 0 / 有差异 exit 2
bash scripts/sync-to-live.sh --apply  # 备份 → 覆盖全部运行时文件 → 校验 → 写 .deployed-from
bash scripts/check-drift.sh           # 仓库 ⇄ 部署目录一致性检查
# 然后在 Pi 里执行 /reload
```

| 脚本 | 用途 |
|---|---|
| `scripts/check-pi-version.sh` | 校验当前 Pi 版本与 `.pi-version` 一致，并输出升级同步清单 |
| `scripts/check-drift.sh` | 仓库与部署目录一致性检查 |
| `scripts/sync-to-live.sh` | 同步 `extensions/subagent/` 全部运行时文件到本机 Pi |
| `scripts/session-summary.sh` | 只读摘要 Pi 会话日志（用于 retrospective） |
| `scripts/hooks/pre-commit` | 提交前 shell 检查与完整真实进程测试；完整 v1 门禁需要真实 Supervisor/Pi RPC，约 90 秒，急用时可用 `--no-verify`（CI 仍会运行完整套件） |

## 文档

- 架构决策：[`docs/adr/0001`](docs/adr/0001-detached-supervisor-and-pi-rpc-executor.md)、
  [`0002`](docs/adr/0002-explicit-capability-bundles-and-provider-registry.md)、
  [`0003`](docs/adr/0003-isolated-run-workspaces-and-controlled-delivery.md)
- 术语：[`GLOSSARY.md`](GLOSSARY.md)
- 规格与 ticket：[`.scratch/pi-native-subagent-orchestration/spec.md`](.scratch/pi-native-subagent-orchestration/spec.md)
- 实现来源与维护：[`extensions/subagent/SOURCE.md`](extensions/subagent/SOURCE.md)
- 变更记录：[`CHANGELOG.md`](CHANGELOG.md)

## 已知边界

- 不提供旧 `single` / `parallel` / `chain` 参数与旧 `--mode json -p --no-session` 协议。
- 不在 v1 内置外部发送、上传、提交或远程记录创建 Provider；External Action 只保留审批门与扩展点。
- Integration 不自动 rebase、merge、解决冲突或强推；Promotion / Integration 的目标漂移与脏状态都会 `blocked`。
- Provider 代码按用户安装的可信代码处理；Capability Policy 与工具 allowlist 不是 OS 级恶意代码沙箱。
- 项目级 Role Profile / Bundle 必须经活跃 Pi UI 显式确认内容摘要并留下审计；未确认、内容变化或无效的项目配置不会静默扩大权限。
- 子任务 usage 不伪造汇总进父 Pi session totals；实际模型记录在 Result Card。
