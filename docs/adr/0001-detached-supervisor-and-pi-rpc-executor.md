# 独立的 Supervisor 与 Pi RPC Executor

任务状态必须独立于父 Pi 会话存在，并支持跨会话查询、等待、暂停、取消和恢复；一次性 Pi 子进程无法提供这些控制能力。我们决定按 Pi agent directory 运行一个按需启动的本地 **Subagent Supervisor**，由它管理常驻的 Pi RPC child process，并为每个 **Task Run** 分配持久 Pi session。`pause` 在确认 session 保存后关闭 RPC 进程，`resume` 重新打开同一 session 和 Run Workspace。

**Considered Options**: 把任务只保存在父 Pi extension 进程内；继续使用一次性 `--mode json -p --no-session` 子进程；维护多个 Pi 版本的兼容 adapter。当前设计优先满足跨会话持久任务与可验证恢复，直接适配当前 Pi 版本。

**Consequences**: 需要本机 IPC、协议和构建标识检查以及 `orphaned` 状态；父 Pi 会话离线不会中断任务，Supervisor 空闲时退出。Pi 升级后同步调整扩展和测试，不保留旧 Supervisor 协议。

**Implementation**: 当前实现通过 `extensions/subagent/client.ts` + `supervisor.mjs` 提供按 Pi agent directory 隔离的 OS-local IPC 与真实 `--mode rpc` Executor，任务存储在 `subagent-supervisor/` 下；协议/构建握手、Recovery Evidence 与 orphaned 处理由 `identity.mjs` / `recovery.mjs` 完成。支持版本固定在仓库根目录 `.pi-version`（1.10.0），`scripts/check-pi-version.sh` 与真实 RPC 集成测试用于 Pi 升级同步检查。
