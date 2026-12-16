# 11: Supervisor 重启、协议不匹配与 orphaned 恢复

**What to build:** 交付 Supervisor 重启和升级边界：持久化 Recovery Evidence，重启后仅当进程身份、启动摘要、session、心跳和事件证据能相互验证时继续观察 running Run；否则标为 orphaned，不自动重跑。扩展与 Supervisor 握手时校验协议和构建标识；不匹配时旧 Supervisor 拒绝新任务，无活动任务时替换，仍有活动任务时不静默杀死也不尝试跨协议解释。

**Blocked by:** 04: 暂停、恢复、取消与超时生命周期

**Status:** done

- [x] Recovery Evidence 持久化并在 Supervisor 重启时可核验
- [x] 可验证的 Run 继续观察；无法验证的 Run 进入 orphaned 且不自动重跑
- [x] orphaned Run 只能显式 cancel 或创建新的 Task Run 处理
- [x] 协议/构建不匹配时旧 Supervisor 不再接受新任务；活动任务不被静默终止
- [x] 测试覆盖重启恢复、orphaned、版本不匹配和活动任务保护

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
