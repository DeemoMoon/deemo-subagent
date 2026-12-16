# 03: 显式 Capability Bundle、Provider Registry 与选择

**What to build:** 将最小只读链路扩展为工具无关的显式能力选择：内置代码和办公逻辑 Bundle 与 Role Profile，Provider Descriptor、Capability Probe 和 Provider Registry 由 Supervisor 持有。任务声明 Capability Requirement，父 agent 在合格候选中选择 Provider；缺失候选在创建 Run 前 blocked，多候选未指定时返回清单，单候选可自动选择。选定 Provider 的具体 Pi tools/resources 才注入 child，Run 创建后 Provider 固定。

**Blocked by:** 02: 后台任务控制与 Task Scope

**Status:** done

- [x] 内置逻辑 Bundle 与代码/办公 Role Profile 可驱动真实任务
- [x] Provider Descriptor 声明能力、质量约束、验证、Side Effect、网络/凭证/成本要求，Probe 记录可用性
- [x] ambient Pi extension、skill、MCP 或 PATH 程序不会自动进入 Registry 或 child allowlist
- [x] 缺 Provider 返回 blocked，多候选要求选择，单候选自动记录，Provider 创建 Run 后不可替换
- [x] 只有选中 Provider 的具体 Pi tools/resources 出现在 child；不存在万能 Provider 调用工具

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
