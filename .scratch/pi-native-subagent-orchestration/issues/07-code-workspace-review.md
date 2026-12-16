# 07: 代码 Run Workspace、候选 commit 与独立审查

**What to build:** 交付代码实现与审查分离：implementer 在新的 Git worktree/branch 中从记录 Base State 工作并产生候选 commit；reviewer 必须由独立 Task Run 和独立 Executor 执行，不能与 implementer 同一 Run。审查结论绑定确切 commit identity、审查范围和验证证据；未审查或审查未通过的候选不能成为 Reviewed Commit。父 agent 显式发起 review，Supervisor 不自动派发。

**Blocked by:** 03: 显式 Capability Bundle、Provider Registry 与选择

**Status:** done

- [x] 每个代码 Task Run 获得独立 Git worktree 与分支，并记录 Base State
- [x] implementer 能产生候选 commit，但不能生成或声明 Reviewed Commit
- [x] reviewer 是独立 Task Run/Executor，不能与 implementer 自审合并
- [x] Reviewed Commit 严格绑定 commit identity、审查范围和验证证据
- [x] 失败、取消或未审查候选不会进入 Reviewed Commit；端到端测试覆盖 worktree 与独立 review

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
