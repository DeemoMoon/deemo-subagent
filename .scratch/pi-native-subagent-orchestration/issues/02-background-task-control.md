# 02: 后台任务控制与 Task Scope

**What to build:** 在最小 Run 链路上交付完整的后台任务控制：start 返回稳定 Task/Run ID，status/await/list 可跨父 Pi 会话查询，Task/Task Run 状态由 Supervisor 持久化。任务按 Pi agent directory 与 workspace identity 组成的 Task Scope 隔离；同一 scope 的多个会话可共享控制，所有修改动作记录来源 session；await 超时不取消任务，后台完成只在 UI 发出非上下文通知。

**Blocked by:** 01: Pi RPC 最小端到端链路

**Status:** ready-for-agent

- [ ] start 创建后台 Run 并返回稳定 Task ID 和 Run ID
- [ ] status、await、list 在父 Pi 会话关闭并重新打开后仍能读取同一任务
- [ ] 跨 Task Scope 的任务不可见、不可控制
- [ ] 同一 scope 多会话控制动作记录来源 session，且不会重复执行任务
- [ ] await 超时返回当前状态且不取消任务；后台完成结果不自动进入父模型上下文
