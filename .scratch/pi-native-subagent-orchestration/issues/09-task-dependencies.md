# 09: 任务依赖与结构化结果引用

**What to build:** 用结构化依赖替代旧字符串占位符：下游任务声明 dependsOn，只在所需上游成功后启动；接收上游 Result Card、结果引用、产物/commit 句柄和验证证据，不接收完整 stdout、日志或隐含上下文。下游必须显式引用上游产物或 commit，结果引用可跨 Pi 会话读取，上游失败、取消、阻塞或验证失败时不会启动下游。

**Blocked by:** 03: 显式 Capability Bundle、Provider Registry 与选择

**Status:** done

- [x] Task Run 可声明 dependsOn，Supervisor 在依赖未满足时保持下游不启动或 blocked
- [x] 下游获得结构化 Result Card 与稳定的产物/commit 引用，不获得完整日志或隐藏历史
- [x] 上游失败、取消、阻塞或验证不成立时下游不执行
- [x] 下游显式引用上游 artifact/commit，引用可跨父 Pi 会话读取
- [x] 端到端测试覆盖成功链、依赖失败阻断与重做

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
