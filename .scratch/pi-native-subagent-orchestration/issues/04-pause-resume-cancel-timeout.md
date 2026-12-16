# 04: 暂停、恢复、取消与超时生命周期

**What to build:** 交付完整可恢复与终止语义：pause 通过 RPC 中止当前 turn，确认 Pi session 已保存后关闭 Executor，Task Run 进入 suspended 且不占并发名额；resume 新建 RPC 进程但打开同一 session 和 Run Workspace；cancel 先正常终止，默认 5 秒宽限期后强制终止整个进程组；超时、失败、取消、阻塞保持终态且不能 resume，默认不自动重试。

**Blocked by:** 02: 后台任务控制与 Task Scope

**Status:** done

- [x] pause 只有在 session 保存可确认时进入 suspended；否则不伪造暂停状态
- [x] suspended Run 不占用 Executor 并发名额
- [x] resume 保持同一 Task Run、Pi session 和 Run Workspace，不创建新 Run
- [x] cancel 终止整个进程组并进入终态 cancelled；部分输出和证据保留
- [x] timeout、failed、blocked、cancelled 不可 resume；重做必须创建新 Task Run
- [x] 测试覆盖 pause/resume、取消进程组、终态拒绝恢复和默认无自动重试

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
