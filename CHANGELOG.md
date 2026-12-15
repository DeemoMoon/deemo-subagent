# Changelog

## [Unreleased]

### 工程
+- `tests/run.sh` 识别 pnpm 全局 shim 与其扁平运行时依赖；`bash tests/run.sh` 在当前
+  Pi 1.10 安装布局下可直接运行，不再依赖手工构造 `PI_PACKAGE_DIR`。
+- 添加 GitHub Actions：安装固定的 Pi 1.10.0 后执行 shell 语法检查和单测，避免只依赖
+  本机的 pre-commit hook。
+- 新增 `scripts/session-summary.sh`：只读地摘要会话里的用户文本、工具调用/结果和可见回复，
+  供 retrospective 使用而不输出 system prompt 或 thinking。
+
+### 配置（仓库外，`~/.pi/agent/agents/`）
- 移除 `examiner`（试卷/教案审查，固定 `workbuddy/kimi-k3-1`）：可用 agent 回到上游示例的
  scout/planner/reviewer/worker。这个目录不在仓库、也不参与同步，改动只影响本机；
  原文件备份在 `backups/agent-examiner-*.tgz`（要从 `[0.1.0]` 那份记录恢复，解压即回）。

### 修正
- **stdout 行切分跟回上游 1.6+ 写法**：拷贝基准 1.5.2 里每个 chunk 都重扫整个缓冲
  （`buffer += data; buffer.split("\n")`），一条大 JSON 被拆成很多 chunk 时退化成 O(n²)。
  现在只重扫「新到的这段 + 未完成的尾巴」，逻辑与上游 1.7.0 一致。
- 该段提成导出的 `createLineAssembler()`（`push()` / `pending()`），并补 4 个用例：
  50 KB 单行切成 997 字节 chunk 只成一行、一个 chunk 多行按序送出、跨 chunk 不重复、
  尾巴只经 `pending()` 在 `close` 时兜底。测试 24 → 28。

### 文档
- `SOURCE.md`：修正「上游 1.6.0 示例里全部存在」的笔误（应为**不存在**，这些 bug
  在 1.7.0 里仍在）；「上游文档：同目录 README.md」指向一个不存在的文件，改为指向
  上游路径；补上「行组装器」与重新同步时要重放的内容。
- `README.md`：测试数 19 → 28，新增「与上游示例的差异」一节。

## [0.1.0] - 2026-11-21

把 `~/.pi/agent/extensions/subagent/`（当时唯一的副本，没有版本控制）收编进仓库。

基线是 pi **1.5.2** 自带示例的副本，来源与"本地改了什么"记在
`extensions/subagent/SOURCE.md`。

### 本地改动（相对上游）
- 四个 agent（scout/planner/reviewer/worker/examiner）的 `model:` 去掉：
  本机未配置 Anthropic，省略后子 agent 继承派发会话的模型与 thinking level。
  这些文件在 `~/.pi/agent/agents/`，**不在本仓库**。
- 源码顶部加「真源在这里 / 部署副本不要直接改」注释（同步时一起下发）。

### 工程
- 仓库结构对齐 `web-tools`：`extensions/`（运行时）+ `tests/`（随仓库、不下发）
  + `scripts/{sync-to-live,check-drift,pull-upstream,hooks/pre-commit}`。
- 19 个单测：frontmatter 解析、scope 覆盖、`formatAgentList`、工具注册与 schema、
  `tool_result` 钩子。全部在临时目录跑，不 spawn 子进程。
- `sync-to-live.sh`：默认 dry-run、先备份、同步后逐文件校验、写 `.deployed-from`。
