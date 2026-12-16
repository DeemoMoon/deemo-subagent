# 12: 保留期、隐私、清理与摘要模式

**What to build:** 交付任务记录的隐私与生命周期：任务存储由 Supervisor 在 Pi agent directory 下按 Task Scope 隔离，仅当前 OS 用户可访问；详细日志默认保留 14 天；支持 pin、显式 cleanup 和仅保留状态与最终摘要模式。自动清理删除过期任务日志、session 和 Run Workspace，但不触碰已经 Promotion 或 Integration 的最终目标文件；cleanup 经过既有 Approval Policy。

**Blocked by:** 05: Approval Policy、Approval Token 与受控副作用; 06: 日常办公 Staged Artifact、Promotion 与 Result Validator; 07: 代码 Run Workspace、候选 commit 与独立审查

**Status:** done

- [x] Task Scope 存储由 Supervisor 管理且仅当前 OS 用户可访问
- [x] 14 天保留策略、pin、cleanup、summary-only 行为可验证
- [x] 清理会删除任务日志/session/Run Workspace，但不删除已 Promotion/Integration 的目标文件
- [x] cleanup 受 Approval Policy 保护，未确认时不执行
- [x] 测试覆盖权限、保留期、pin、摘要模式和清理边界

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
