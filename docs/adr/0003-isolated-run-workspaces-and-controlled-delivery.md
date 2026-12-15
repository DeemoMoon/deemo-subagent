# 隔离的 Run Workspace 与受控交付

并行或失败的任务不能直接污染共享工作区，候选结果也不能在未经检查时覆盖目标。我们决定每个 **Task Run** 获得独立 **Run Workspace**：代码任务使用 Git worktree 和候选 commit，文件任务使用 staged artifact directory。重试创建新 Run 和新工作区，`resume` 才复用原工作区。代码变更必须经过独立 reviewer Run 形成 **Reviewed Commit**，文件必须经过 **Promotion**；Integration 和 Promotion 都先验证 **Base State**、审批和独立 **Result Validator**，目标漂移或冲突时进入 `blocked`。

**Considered Options**: 让所有 child 直接在共享目录中修改；使用一个长期复用分支或临时目录；由 child 自己声明完成并交付。隔离工作区和受控交付增加存储与检查步骤，但避免并行覆盖、隐藏冲突和自审自交付。

**Consequences**: worktree、session 和日志会占用额外磁盘，按保留策略清理；Integration 不自动 rebase 或解决冲突；失败和未交付的工作区保留到显式 `cleanup` 或保留期结束。

**Implementation**: `supervisor.mjs` 为代码 Role 创建从 Base State 出发的 worktree/branch，`review` 强制独立 Task Run/Executor/session 并绑定确切 commit、scope diff digest 与验证证据，`integrate` 只接受该 Reviewed Commit 且目标分支/Base State/干净工作树/冲突检查失败时 `blocked`。办公 Role 在 stage artifact directory 生成产物，Result Validator 检查存在性、摘要、可解析性与不变量，`promote` 在 Approval Token 与 Base State 检查后交付；`cleanup` 与自动保留期清理只删除 Supervisor-owned 工作区/日志/session，不触碰已 Promotion 或 Integration 的目标。
