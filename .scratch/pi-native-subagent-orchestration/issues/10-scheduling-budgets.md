# 10: 调度预算、模型约束与队列公平性

**What to build:** 交付可配置且可验证的默认调度边界：每 workspace 最多 4 个运行中 Executor，每 Supervisor 最多 8 个，同 workspace FIFO、多 workspace 轮转；suspended 和 awaiting-approval 不占名额；委派深度默认 1、显式最多 2；模型默认继承父级并只能在 Role Profile 与父级上限内收窄，实际模型被记录；默认超时、摘要和预算可由 Pi agent directory 配置调整。

**Blocked by:** 03: 显式 Capability Bundle、Provider Registry 与选择

**Status:** done

- [x] workspace 并发 4、Supervisor 并发 8 的默认限制在真实进程中生效
- [x] 同 workspace FIFO、多 workspace 轮转；暂停/等待状态释放名额
- [x] 委派深度与子角色工具限制在 Supervisor 中强制执行
- [x] 模型只能在 Role Profile 与父级上限内选择，启动前记录实际模型；不可用模型不静默回退
- [x] 配置可调整默认值且不改变任务语义；测试覆盖并发、排队、公平性和预算收窄

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
