# 08: Approval-gated Integration

**What to build:** 交付 Reviewed Commit 的受控 Integration：subagent_apply integrate 只能应用审查通过的确切 Reviewed Commit，经过 Approval Policy 和 Base State 检查。目标分支或基础 commit 变化、目标工作区不干净、出现冲突时 blocked；不自动 rebase、合并、解决冲突或强推。成功集成记录实际提交、目标位置和验证证据，并保留 Run Workspace 直到清理策略处理。

**Blocked by:** 05: Approval Policy、Approval Token 与受控副作用; 07: 代码 Run Workspace、候选 commit 与独立审查

**Status:** done

- [x] integrate 只接受确切的 Reviewed Commit，并消费有效 Approval Token
- [x] 目标分支、Base State 或工作区发生漂移时 blocked
- [x] 冲突和脏工作树不会被自动修复、rebase、merge 或 force
- [x] 成功集成记录目标 commit 与证据，失败不修改目标分支
- [x] 端到端测试覆盖成功集成、漂移阻断、脏工作树和冲突

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
