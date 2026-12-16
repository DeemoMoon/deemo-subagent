# 01: Pi RPC 最小端到端链路

**What to build:** 通过公开 Pi 工具边界交付最小可用的 Pi-native Delegated Task 链路：按需启动本地 Subagent Supervisor，通过 OS-local IPC 创建 Task Run，以 Pi RPC Executor 和持久 Pi session 执行一个最小只读 Role Profile，返回最小 Result Card。child 只获得显式声明的只读工具与资源，不继承 ambient Pi 扩展、技能、MCP 或项目上下文；测试使用真实 Supervisor、真实 Pi RPC 与确定性本地测试模型。

**Blocked by:** None (can start immediately)

**Status:** done

- [x] 公开 Pi 工具边界可执行一个只读任务并获得 Result Card
- [x] Supervisor 按 Pi agent directory 按需启动并通过本地 IPC 管理 Task Run
- [x] Executor 是持久 Pi session 的 RPC child process
- [x] child 工具由显式只读 Bundle 和 allowlist 决定，未声明资源不可用
- [x] 测试通过公开工具 seam 验证真实 Supervisor、Pi RPC、session 与结果

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
