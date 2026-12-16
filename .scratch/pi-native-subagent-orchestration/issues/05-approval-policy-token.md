# 05: Approval Policy、Approval Token 与受控副作用

**What to build:** 建立四类 Side Effect 与 Approval Policy：read、isolated-write、controlled-delivery、external-action。等待审批跨父会话持久存在，await 超时不改变状态；只有活跃 Pi UI 中的用户确认才让 Supervisor 内部创建绑定 Task Run、动作、目标、内容/参数摘要和过期时间的单次 Approval Token，并立即消费。Token 不返回给模型，不可伪造、查看或跨 resume/retry 复用。首条可演示的受控副作用通过 subagent_apply cleanup 完成。

**Blocked by:** 02: 后台任务控制与 Task Scope; 04: 暂停、恢复、取消与超时生命周期

**Status:** done

- [x] read 和 isolated-write 不需要逐文件审批；controlled-delivery 与 external-action 必须审批
- [x] 无 UI、用户拒绝或等待中时动作不会执行，任务保持 awaiting-approval
- [x] 用户确认后 Token 仅在 Supervisor 内部生成并立即消费，模型不可见且不能重放
- [x] 恢复、重试或参数变化后旧审批不可复用
- [x] subagent_apply cleanup 通过真实审批门执行；测试用受控副作用 fixture 覆盖 external-action 边界

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
