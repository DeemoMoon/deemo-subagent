# Changelog

## 前台版

- `subagent` 直接启动一次性 Pi 子进程；`role` 描述列出五个内置角色的用途，默认 `scout`。角色提示词固定在扩展代码里，不支持自定义角色。
- 首次使用须通过 `/subagent-set` 或 `subagent.json` 设置共享默认模型和思考档。两项各自按本次任务覆盖、角色配置、子任务默认值回退；显式覆盖无效时报错。
- `/subagent-set` 提供带边框的键盘设置面板；`/subagent` 支持带边框的手动派发和运行进度面板，复用工具的任务执行和 usage 记账，不触发父模型自动回复。
- 子 Pi 只开放受限文件工具，`grep`/`find` 使用 Pi 管理的 `rg`/`fd` 并排除 `.git` 和符号链接；没有 shell。
- 运行时通过 Pi 原生工具更新发布阶段、当前文件工具调用和最近一次调用结果；不保存逐步轨迹。
- 工具说明明确提示独立任务可在同一轮并行调用；默认最多保留 6 个未结束任务、并发运行 3 个，超出排队，第 7 个直接失败；排队进度使用 `status: "queued"`。
- `~/.pi/agent/subagent.json` 支持 `limits.maxTasks` 和 `limits.maxConcurrency`，严格校验；并行调用仍各自返回结果，父 Pi 负责综合。
- 进度和最终结果提供 `model`、`thinkingLevel` 与累计 `usage`（输入、输出、缓存读写、命中率和费用）；运行中实时更新，并通过 `pi.appendUsage` 计入父会话统计。
- 以 90 秒提醒、5 分钟无进展保护、15 分钟总上限取代 90 秒硬时限。无进展和总上限可配置，超时返回阶段、原因和可用的部分正文，不影响取消语义。
- 编码任务从已提交的 `HEAD` 创建独立 worktree，返回任务报告及候选 commit（如有）；不自动应用。
- 移除 Supervisor 和 `subagent_apply`，不提供后台队列、跨会话恢复、依赖编排或办公交付；不迁移、删除历史任务数据。

## 历史：已移除的 Pi-native orchestration v1（tickets 01-13）

以下记录已被前台版取代，仅保留 v1 变更历史，不代表当前工具接口或行为；当时的实现、规格和已关闭工单见 Git `0e8f854`。

#### 架构与控制面
- 按 Pi agent directory 运行本地 Subagent Supervisor（OS-local IPC、按需启动、空闲退出），
  通过真实 Pi RPC Executor 与持久 Pi session 执行 Delegated Task；Task Scope 由 Pi agent
  directory 与 workspace identity 隔离，跨父会话可查询/等待/控制并记录来源 session 审计。
- 公开 Pi 工具改为 `subagent`（`providers`、`run`、`review`、`start`、`status`、`await`、
  `list`、`pause`、`resume`、`cancel`、`pin`、`unpin`、`summary-only`）与
  `subagent_apply`（`promote`、`integrate`、`cleanup`）；移除旧 `single`/`parallel`/`chain`
  参数协议与 `--mode json -p --no-session` 同步子进程模型。
- 生命周期覆盖 `queued`、`running`、`awaiting-approval`、`suspended`、`completed`、
  `complete-with-limitations`、`blocked`、`failed`、`cancelled`、`timed-out`、`orphaned`；
  `pause` 确认 session 保存后释放 Executor，`resume` 复用同一 session/Run Workspace，
  `cancel` 宽限期后终止进程组并保持终态不可恢复，默认不自动重试。

#### 能力、审批与交付
- 显式 Capability Bundle（`code-read`、`code-change`、`research`、`local-artifacts`）
  与 Provider Descriptor / Capability Probe / Provider Registry；ambient Pi extensions、
  skills、MCP、项目上下文与 PATH 程序不进入 Registry 或 child allowlist；缺 Provider
  `blocked`，多候选需选择，Run 创建后 Provider 固定，仅注入被选中 Provider 的工具/资源。
- 四类 Side Effect（`read`、`isolated-write`、`controlled-delivery`、`external-action`）
  与 Approval Policy；无 UI 保持 `awaiting-approval` 且跨会话持久，UI 确认后内部生成并
  立即消费单次 Approval Token，不返回给模型、不可伪造或重放，拒绝/取消不会自动批准。
- 代码 Run Workspace 使用 Git worktree/独立分支与 Base State，implementer 只产生候选
  commit；父 agent 显式 `review` 由独立 reviewer Task Run/Executor 形成绑定确切 commit
  identity、审查范围与验证证据的 Reviewed Commit；`integrate` 经审批只应用该 Reviewed
  Commit，目标漂移、脏工作树或冲突时 `blocked`，不自动 rebase/merge/force 并保留工作区。
- 办公 `author`/`analyst` 在独立 staged artifact directory 工作；Result Validator 独立
  验证存在性、摘要、可解析性与声明不变量，关键失败 `blocked`，非关键限制记录为
  `complete-with-limitations`；`promote` 经审批与 Base State 漂移检查交付，目标变化时展示
  当前差异并要求重新确认，交付前不改写目标。
- `dependsOn` 依赖门与结构化 Result Card/验证证据/artifact/commit 引用；下游不接收上游
  完整 stdout、日志或隐藏历史，上游失败/取消/验证不成立时不启动下游。
- 默认每 workspace 4 / 每 Supervisor 8 运行中 Executor，同 workspace FIFO、多 workspace
  轮转；`suspended`/`awaiting-approval` 释放名额；默认委派深度 1、显式最多 2，子角色默认
  不可用 `subagent`/`subagent_apply`；模型继承父级且只能在 Role Profile/预算内收窄并记录
  实际模型。
- Supervisor 重启以 Recovery Evidence 相互核验继续观察 running Run，无法核验标为
  `orphaned` 且不自动重跑；协议/构建不匹配拒绝新任务、活动任务不被静默终止，空闲时自动
  替换旧 Supervisor。
- Supervisor-owned 存储按 Task Scope 隔离且仅当前 OS 用户可访问；详细日志默认保留 14 天，
  支持配置、`pin`、显式受审批保护的 `cleanup` 与 `summary-only`；清理不删除已 Promotion
  或 Integration 的目标文件/分支。

### 代码审查修复（integration branch review）

- 项目工作区配置不再静默进入能力：相对资源只锚定可信配置目录；项目级 Role Profile/Bundle 需活跃 Pi UI 显式确认内容摘要并写入审计，拒绝/无效/变化需重新确认。
- 修复审查 fail-closed（缺失/畸形/歧义结论不形成 Reviewed Commit）、多批准审查歧义 Integration 阻断、Approval 请求跨 TTL 保持 pending、内部单次 Token 绑定并原子消费、仅活跃父 UI 可 approve/reject（拒绝 Executor 后代/无关进程）。
- 强制执行 Role Profile 的 `allowedSubagents`、Side Effect 上限、Result Contract 与 Workspace Strategy 白名单；per-task retention 覆盖优先生效。
- pause 无法确认 session 时保持健康 running；status/list/await 只读不改写 task.json 或触发清理，retention sweep 事件驱动；tasksById 缓存有界；awaiting-approval 保持 Supervisor 存活；后台通知循环等待长任务。
- 公开 schema 收敛到文档化 action/参数；Result Card 改用 `providerView`，`sessionFile` 不进入依赖引用；build id 覆盖 config.mjs 等运行时模块；共享 line/status 模块并移除死代码 `agents.ts`/旧别名。
- 新增 `tests/review-fixes.test.ts` 与 `tests/support/harness.ts` 回归覆盖，并更新 spec/README/ADR/GLOSSARY/SOURCE 与部署文件清单。

### 测试、文档与维护
- 新增 `tests/v1-acceptance.test.ts`：通过公开工具 seam 用确定性本地测试模型/Provider
  组合代码与办公完整旅程，覆盖生命周期、审批、worktree/review/integration、staged
  artifact/promotion、依赖、调度、恢复与保留，不依赖外部网络或 live 模型。
- 新增 `tests/pi-rpc-tracer.test.ts` 至 `tests/retention-privacy-cleanup.test.ts` 等各
  ticket 的真实 Supervisor/Pi RPC 端到端测试与纯单测；`bash tests/run.sh` 识别 pnpm 全局
  shim 与扁平运行时依赖，在当前 Pi 1.10 安装布局下串行运行完整套件。
- 新增 `.pi-version`（1.10.0）与 `scripts/check-pi-version.sh`，记录 Pi 升级时同步更新扩展、
  真实 RPC 集成测试和文档的检查流程；GitHub Actions 读取固定版本安装 Pi，执行 shell 语法
  检查、版本检查和完整测试。
- `scripts/sync-to-live.sh` 与 `scripts/check-drift.sh` 同步全部运行时文件；移除会覆盖
  Pi-native 实现的旧 `scripts/pull-upstream.sh`。
- 重写 README 与 `extensions/subagent/SOURCE.md`，更新 GLOSSARY、ADR、spec 与 ticket 13，
  使文档描述最终 Pi-native v1 行为，旧一次性 API 文档不再作为契约。

## [0.1.0] - 2026-11-21

把 `~/.pi/agent/extensions/subagent/`（当时唯一的副本，没有版本控制）收编进仓库。

基线是 Pi **1.5.2** 自带示例的副本，来源说明见历史文件 `5a9b356:extensions/subagent/SOURCE.md`。

### 本地改动（相对上游）
- 四个 agent（`scout`、`planner`、`reviewer`、`worker`）的 `model:` 去掉：
  本机未配置 Anthropic，省略后子 agent 继承派发会话的模型与 thinking level。
  这些文件在 `~/.pi/agent/agents/`，**不在本仓库**。
- 源码顶部加「真源在这里 / 部署副本不要直接改」注释（同步时一起下发）。

### 工程
- 仓库结构对齐 `web-tools`：`extensions/`（运行时）+ `tests/`（随仓库、不下发）
  + `scripts/{sync-to-live,check-drift,pull-upstream,hooks/pre-commit}`。
- 19 个单测：frontmatter 解析、scope 覆盖、`formatAgentList`、工具注册与 schema、
  `tool_result` 钩子。全部在临时目录跑，不 spawn 子进程。
- `sync-to-live.sh`：默认 dry-run、先备份、同步后逐文件校验、写 `.deployed-from`。

## [0.0.x] 历史记录（旧一次性实现）

- 修复 stdout 行切分：只重扫新到片段 + 未完成尾巴，并提取 `createLineAssembler()`
  及跨 chunk/大行/尾巴测试。
- 保留上游示例的若干 bug 修补记录（半截 stdout 证据、`stopReason === "length"` 截断标记、
  chain 预览 `[prev]`、SIGKILL 后兜底）；这些旧一次性实现已被 v1 Pi-native 重构取代。
- 新增 `scripts/session-summary.sh`：只读摘要 Pi 会话日志，供 retrospective 使用。
