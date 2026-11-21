# Changelog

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
