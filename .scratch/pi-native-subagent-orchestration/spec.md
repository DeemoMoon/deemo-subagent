Status: historical v1 (superseded by the foreground subagent)

# Pi-native Subagent Orchestration

> Historical v1 design record. This describes the removed Supervisor orchestration system, not the current API or behavior. Current behavior is documented in `README.md` and `docs/adr/0004-foreground-subagents.md`; the v1 implementation remains in Git history at `0e8f854`.

## Problem Statement

当前 `subagent` 扩展沿用上游示例的一次性 Pi 子进程模型：每个调用以无会话方式启动 child，父任务同步等待结果，没有持久任务状态，也没有可跨父 Pi 会话继续的 **Delegated Task**。它只支持旧的 single / parallel / chain 参数，没有 **Subagent Supervisor**、Pi RPC 控制通道、独立 **Run Workspace**、**Provider Registry**、**Approval Token** 或对结果和交付动作的独立验证。

这对需要可靠委派代码任务、同时兼顾日常办公任务的用户不够：

- 子任务创建后不能在父会话关闭后继续管理；
- 写入型并行任务没有隔离，容易污染共享工作区；
- 角色只能通过提示词和部分工具参数表达，无法构成可审计的 **Authority Policy**；
- 具体工具和用户环境耦合，缺少工具无关的 **Capability Requirement** 选择机制；
- 子 agent 可以自称完成，缺少 **Result Contract** 和独立 **Result Validator**；
- 文件交付和代码集成没有 Base State 检查、独立审查和审批门；
- 用户无法区分失败、取消、阻塞、暂停、超时和失联任务，也不能可靠恢复正确状态。

## Solution

将扩展重建为完全贴合当前 Pi 最新版本的 Pi-native subagent orchestration 系统：

- 以一个按 Pi agent directory 管理的本地 **Subagent Supervisor** 持久化任务状态和控制 **Executor**；
- 以 Pi RPC child process 执行每个 **Task Run**，并为每个 Run 保留独立、持久的 Pi session；
- 使用 Pi **Role Profile**、显式 **Capability Bundle**、**Capability Requirement**、**Provider Descriptor**、**Capability Probe** 和 **Provider Registry** 描述并选择能力；
- 为每个 Run 分配独立 **Run Workspace**：代码任务使用 Git worktree 与候选 commit，办公任务使用 staged artifact directory；
- 用明确的状态机管理 queued、running、awaiting-approval、suspended、completed、complete-with-limitations、blocked、failed、cancelled、timed-out 和 orphaned；
- 将 Authority Policy 与 Approval Policy 分离，Approval Token 只在用户确认时内部生成并立即消费；
- 用独立 reviewer Run 形成 **Reviewed Commit**，用 **Promotion** 交付文件，用 Base State 漂移检查阻止把过期结果写入已变化的目标；
- 用 Result Card 返回简洁、结构化、可验证的结果，而不是把完整日志或模型对话直接注入父上下文；
- 提供两个 Pi 工具：`subagent` 管理任务，`subagent_apply` 执行受控交付与清理。

## User Stories

### 产品定位与 Pi 集成

1. 作为 Pi 用户，我希望这个扩展只围绕当前支持的 Pi 版本设计，以便实现直接使用最新 Pi 能力而不背负旧版本兼容负担。
2. 作为 Pi 用户，我希望扩展保持 Pi-native，以便任务继续使用 Pi 的模型、工具、session、扩展和 UI 语义。
3. 作为代码开发者，我希望代码侦察、实现和审查获得最完整的预设能力，以便最常见工作流拥有最佳体验。
4. 作为日常办公用户，我希望通过同一个编排内核完成资料研究、文档起草和表格分析，以便不必学习第二套子 agent 模型。
5. 作为父 Pi agent，我希望通过清晰工具接口创建、查询和等待任务，以便在独立上下文和主线工作之间切换。
6. 作为父 Pi agent，我希望简单任务可以一次调用创建并等待结果，以便不必为每个简单委派执行两步操作。
7. 作为父 Pi agent，我希望后台任务结果不会自动注入上下文，以便只在显式等待或查询时加载结果，避免上下文突然膨胀。
8. 作为父 Pi agent，我希望使用 Result Card 获取状态、结果引用、验证证据和限制，以便以较少上下文理解子任务产出。
9. 作为 Pi 用户，我希望不再使用旧的一次性 `subagent` 参数协议，以便接口结构围绕新任务模型表达而不是迁就旧 schema。

### Task 模型与 Role Profile

10. 作为任务发起者，我希望每个 **Delegated Task** 同时声明 Role Profile、Authority Policy、Workspace Strategy、Result Contract 和 Approval Policy，以便任务边界完整且可审计。
11. 作为任务发起者，我希望任务只声明所需的 Capability Requirement，而不写死具体工具名称，以便 Provider 可以替换。
12. 作为任务发起者，我希望未填写的任务属性从 Role Profile 取默认值，以便常见任务无需重复配置全部维度。
13. 作为安全敏感用户，我希望 Task 只能收窄 Role Profile 与父任务的权限，不能扩大权限，以便自然语言任务描述不能突破角色边界。
14. 作为安全敏感用户，我希望项目级 Role Profile 在首次使用时要求项目确认，以便仓库内文件不能静默扩大权限。
15. 作为 Pi 用户，我希望 Role Profile 继续来自 Pi 的 Agent Markdown 与既有发现机制，以便沿用已有 agent 配置习惯。
16. 作为 Pi 用户，我希望扩展对 Role Profile 的能力、可委派子角色和结果类型字段做校验，以便错误配置在创建 Run 前被拒绝。
17. 作为 Pi 用户，我希望默认最大委派深度为一跳，并在 Role Profile 显式允许时最多两跳，以便避免无界递归。
18. 作为 Pi 用户，我希望子角色默认不能获得 `subagent` 工具，以便子 Executor 不能自行继续派生子任务。
19. 作为模型选择者，我希望子任务默认继承父模型和 thinking level，以便行为与父会话一致。
20. 作为模型选择者，我希望在 Role Profile 允许的模型集合内为任务选择更合适的模型，以便平衡能力与成本。
21. 作为模型选择者，我希望任务不能选择角色集合外的模型或超过父级成本限制的模型，以便资源预算不会失控。
22. 作为 Pi 用户，我希望 Supervisor 在启动 Executor 前记录实际模型，以便事后知道任务真正由哪个模型完成。

### Scope、Supervisor 与 Executor

23. 作为 Pi 用户，我希望 Supervisor 按 Pi agent directory 隔离，以便不同认证或配置目录的任务互不混淆。
24. 作为 Pi 用户，我希望 Supervisor 按需启动并在空闲 30 分钟后退出，以便不需要常驻系统服务。
25. 作为 Pi 用户，我希望同一 Task Scope 下的多个 Pi 会话连接同一个 Supervisor，以便父会话关闭后仍能查询和管理正在运行的任务。
26. 作为 Pi 用户，我希望只有同一 agent directory 和 workspace identity 下的会话能查看和控制任务，以便项目间任务状态隔离。
27. 作为 Pi 用户，我希望同一 Task Scope 下多个会话的读取、等待、暂停、取消和恢复动作都记录来源 session，以便审计谁修改了任务。
28. 作为 Pi 用户，我希望父 Pi 会话离线不会暂停或终止 Executor，以便后台任务继续运行。
29. 作为 Pi 用户，我希望 Executor 使用 Pi RPC child process，以便 Supervisor 可以发送 prompt、接收事件并执行运行中控制。
30. 作为 Pi 用户，我希望每个 Task Run 使用独立且持久的 Pi session，以便恢复时延续已有模型上下文。
31. 作为 Pi 用户，我希望 `pause` 在确认 Pi session 保存后关闭 RPC Executor，以便暂停任务不占用进程和并发名额。
32. 作为 Pi 用户，我希望 `resume` 用新的 RPC 进程打开同一 Pi session 和 Run Workspace，以便恢复行为不依赖暂停期间的 OS 进程。
33. 作为 Pi 用户，我希望扩展与 Supervisor 交换协议和构建标识，以便升级后不会用新控制协议解释旧进程。
34. 作为 Pi 用户，我希望标识不匹配且没有活动任务时自动启动当前 Supervisor，以便正常升级。
35. 作为 Pi 用户，我希望标识不匹配但仍有活动任务时不静默杀死旧 Supervisor，以便不丢失正在执行的工作。
36. 作为 Pi 用户，我希望不能在旧 Supervisor 上提交新任务，以便阻止跨协议不一致造成损坏。

### 工作区、并行与调度

37. 作为代码开发者，我希望每个代码 Task Run 获得独立 Git worktree 和分支，以便并行任务不会改写同一个工作目录。
38. 作为办公用户，我希望每个办公 Task Run 获得独立 staged artifact directory，以便后台编辑不会直接覆盖目标文件。
39. 作为父 agent，我希望 retry 创建新的 Task Run 和新 Run Workspace，以便失败或取消任务的半成品不会污染重试。
40. 作为父 agent，我希望 resume 复用被暂停 Run 的 Run Workspace，以便继续未完成工作。
41. 作为 Pi 用户，我希望任务开始时记录 Base State，以便后续集成或交付时检测目标漂移。
42. 作为 Pi 用户，我希望失败、取消和未交付的 Run Workspace 保留到显式清理或保留期结束，以便检查和审计。
43. 作为 Pi 用户，我希望每 workspace 默认最多同时运行 4 个 Executor，以便限制资源消耗。
44. 作为 Pi 用户，我希望每 Supervisor 默认最多同时运行 8 个 Executor，以便全局资源可控。
45. 作为 Pi 用户，我希望同一 workspace 的排队任务按创建顺序执行，以便行为可预测。
46. 作为多项目用户，我希望不同 workspace 竞争全局名额时 Supervisor 轮转调度，以便一个 workspace 不会长期饿死其他 workspace。
47. 作为 Pi 用户，我希望 `suspended` 和 `awaiting-approval` 任务不占用 Executor 并发名额，以便释放资源给可运行任务。

### 能力、Bundle 与 Provider

48. 作为安全敏感用户，我希望 Executor 不自动继承用户全局 Pi extensions、skills、MCP 或项目上下文，以便环境变化不会静默扩大任务能力。
49. 作为任务设计者，我希望 Capability Bundle 显式声明工具、资源和可能的 Side Effect，以便任务能力集可审查。
50. 作为任务设计者，我希望只有 Bundle 声明的 Input Resource 才进入 child 上下文，以便代码任务获得必要规则而不会读取任意全局上下文。
51. 作为用户，我希望内置 Bundle 随扩展版本提供，以便常用角色开箱可用。
52. 作为用户，我希望用户级 Pi agent directory 可以定义额外 Bundle，以便按自己的环境扩展能力。
53. 作为用户，我希望项目级 Bundle 首次使用时需要确认，以便项目仓库不能自行提升权限。
54. 作为用户，我希望只有被已启用 Bundle 明确引用的扩展、技能或 MCP 资源才能贡献 Provider，以便 ambient 环境不进入 Registry。
55. 作为用户，我希望 PATH 中恰好存在的程序不会被自动当作通用能力 Provider，以便能力来自声明而不是碰巧安装。
56. 作为 Provider 作者，我希望 Provider Descriptor 声明能力、质量约束、验证方式、Side Effect、网络、凭证和成本要求，以便 Supervisor 能统一比较候选。
57. 作为 Provider 作者，我希望 Capability Probe 在任务启动前验证 Provider 当前可用性，以便不可用实现不会进入候选。
58. 作为任务发起者，我希望任务在没有合格 Provider 时立即返回 blocked 与原因，以便在消耗预算前知道缺少什么能力。
59. 作为任务发起者，我希望有多个 Provider 且未指定时看到候选清单，而不是由 Supervisor 猜测，以便自己选择合适工具。
60. 作为任务发起者，我希望只有一个明确候选时 Supervisor 可以自动选择并记录 Provider，以便减少不必要往返。
61. 作为任务发起者，我希望 Task Run 创建后 Provider 固定，切换实现必须创建新 Run，以便结果证据与实现绑定。
62. 作为父 agent，我希望选中的 Provider 把具体 Pi tools/resources 注入 child，而不是提供万能 Provider 调用工具，以便模型看到清晰工具。
63. 作为安全敏感用户，我希望未选中的 Provider 工具不进入 child allowlist，以便减少工具暴露和误用。
64. 作为 Pi 用户，我希望 Provider 代码被视为用户安装的可信代码，而能力策略只用于防止任务越权，以便不错误承诺 OS sandbox。

### 生命周期与控制

65. 作为父 agent，我希望任务状态包含 queued、running、awaiting-approval、suspended、completed、complete-with-limitations、blocked、failed、cancelled、timed-out 和 orphaned，以便不同情况不被混成一个 failed。
66. 作为父 agent，我希望 `run` 创建并等待一个任务，以便简单任务无需显式 start 再 await。
67. 作为父 agent，我希望 `start` 返回稳定 Task ID/Run ID 并立即返回，以便在后台执行期间继续主线工作。
68. 作为父 agent，我希望 `status` 返回当前状态而不改变任务，以便随时检查进度。
69. 作为父 agent，我希望 `await` 在任务完成时返回 Result Card，超时只返回当前状态而不取消任务，以便轮询和长任务管理可预测。
70. 作为父 agent，我希望 `list` 只列出当前 Task Scope 内任务，以便查看可控制任务。
71. 作为父 agent，我希望 `cancel` 先正常终止、宽限期后强制终止整个进程组，以便停止不响应任务。
72. 作为父 agent，我希望 cancelled 为终态且不能 resume，以便取消意味着明确放弃该 Run。
73. 作为父 agent，我希望 `pause` 只对可恢复运行生效，以便不会把已完成或失败任务伪装成暂停。
74. 作为父 agent，我希望 `resume` 只对 suspended Run 生效，以便不能“恢复”失败、超时、阻塞或取消的任务。
75. 作为父 agent，我希望默认不自动重试，以便重复模型调用、产物和副作用不会发生。
76. 作为 Pi 用户，我希望 Supervisor 重启后只有在 Recovery Evidence 相互验证成功时才继续观察 running Run，以便不凭 PID 猜测进程身份。
77. 作为 Pi 用户，我希望无法验证的旧 Run 标为 orphaned 且不自动重跑，以便避免重复写入和重复副作用。
78. 作为用户，我希望 orphaned Run 由明确 cancel 或创建新 Task Run 处理，以便恢复动作由人/父 agent 决定。

### 任务依赖与结果

79. 作为父 agent，我希望下游任务用 dependsOn 引用上游任务，以便表达顺序而不依赖字符串占位符。
80. 作为父 agent，我希望下游获得上游 Result Card、结果引用、产物或 commit 句柄和验证证据，而不是完整 stdout，以便控制上下文。
81. 作为父 agent，我希望上游失败、取消、阻塞或验证不成立时下游不启动，以便依赖失败不会传播错误结果。
82. 作为父 agent，我希望下游必须显式引用上游 artifact/commit，不共享隐式全局状态，以便任务链可审查和重做。
83. 作为父 agent，我希望后台任务完成只在 Pi UI 显示非上下文通知，以便用户知道进度而不自动改变模型上下文。
84. 作为父 agent，我希望 Result Card 在多个父会话之间可重复读取，以便不重复执行任务。

### 权限与审批

85. 作为安全敏感用户，我希望 Authority Policy 决定最大可做操作，Approval Policy 决定当前是否可做，以便允许能力和当前批准不混淆。
86. 作为安全敏感用户，我希望 read 与 isolated-write 不需要逐文件审批，以便子 agent 可以在隔离工作区自主工作。
87. 作为安全敏感用户，我希望 controlled-delivery 必须获得 Approval Token，以便 Promotion、Integration 和其他共享目标修改受控。
88. 作为安全敏感用户，我希望 external-action 必须获得 Approval Token，以便发送、上传、提交和远程记录创建不会自动发生。
89. 作为安全敏感用户，我希望 Approval Token 不返回给模型，以便模型不能查看、伪造或重放令牌。
90. 作为 Pi 用户，我希望模型调用 `subagent_apply` 时扩展在 Pi UI 展示动作、目标、摘要和影响，以便确认基于实际内容。
91. 作为 Pi 用户，我希望确认后才由 Supervisor 内部生成并立即消费 Approval Token，以便旧确认不会被后续恢复或重试使用。
92. 作为 Pi 用户，我希望无 UI 时动作保持 awaiting-approval，而不是默认通过，以便 print/json 模式不能绕过审批。
93. 作为 Pi 用户，我希望 awaiting-approval 跨父会话持久存在，并在用户确认、拒绝或取消前不自动消失，以便离线期间请求不会丢失。
94. 作为 Pi 用户，我希望放弃等待或取消任务不会自动批准任何动作，以便安全状态失败关闭。

### 代码交付与审查

95. 作为代码开发者，我希望 implementer 只能产生候选 commit，不能自行形成 Reviewed Commit，以便实现与审查分离。
96. 作为代码审查者，我希望 review 由独立 Task Run 和独立 Executor 完成，以便不能自审。
97. 作为代码审查者，我希望审查结论绑定确切 commit identity、审查范围和验证证据，以便集成只接受审查过的变更。
98. 作为父 agent，我希望显式发起 reviewer 任务，而不是 implementer 完成后自动派发，以便编排行为符合显式委派。
99. 作为代码开发者，我希望 Integration 只应用确切 Reviewed Commit，并在目标分支或 Base State 变化时 blocked，以便不把旧审查应用到新目标。
100. 作为代码开发者，我希望 Integration 不自动 rebase、解决冲突或强推，以便冲突需要明确处理。
101. 作为代码开发者，我希望目标工作区不干净时拒绝 Integration，以便不会把任务变更和现有本地修改混在一起。
102. 作为代码开发者，我希望 task 的 Run Workspace 在成功集成前不覆盖主工作区，以便保留可检查证据。

### 文件交付与验证

103. 作为办公用户，我希望 author 和 analyst 只在 staged artifact directory 中生成产物，以便原始文档不被后台任务直接覆盖。
104. 作为办公用户，我希望 Promotion 前校验目标不存在或内容摘要仍等于 Base State，以便目标在这段时间被修改时不会静默覆盖。
105. 作为办公用户，我希望目标已经变化时看到当前差异并重新审批覆盖，以便覆盖决定针对最新内容。
106. 作为办公用户，我希望扫描、加密、格式保真或结构限制导致无法验证时返回 complete-with-limitations 或 blocked，以便限制可见。
107. 作为办公用户，我希望产物交付由 Result Validator 检查存在性、摘要、可解析性和声明的不变量，以便 child 的完成声明不是证据。
108. 作为办公用户，我希望关键验证失败时为 blocked，非关键限制明确记录后才允许 complete-with-limitations，以便完成状态有明确门槛。
109. 作为 Pi 用户，我希望完整的 Result Card 记录输入摘要、操作、验证证据、限制和下一步，以便审阅交付物而不用遍历完整日志。

### API、持久化、隐私与可维护性

110. 作为父 agent，我希望 `subagent` 暴露 providers、run、start、status、await、list、cancel、pause、resume 等任务操作，以便控制和派发清晰分组。
111. 作为父 agent，我希望 `subagent_apply` 暴露 promote、integrate、cleanup，以便受控交付与任务管理分离。
112. 作为父 agent，我希望 `subagent_apply` 不会暴露给普通 child Role Profile，以便子 agent 不能自行集成自己的输出。
113. 作为 Pi 用户，我希望每个 Task Run 的状态、session、日志、Recovery Evidence、Run Workspace 引用和审批记录由 Supervisor 持久化，以便重启后仍可审计。
114. 作为隐私敏感用户，我希望任务记录位于 Pi agent directory 下按 Task Scope 隔离的 supervisor-owned storage，而不是项目工作区，以便不污染仓库。
115. 作为隐私敏感用户，我希望任务目录只对当前 OS 用户可访问，以便其他本机用户不能读取任务内容。
116. 作为隐私敏感用户，我希望详细日志默认保留 14 天，以便排障和恢复有足够窗口但不无限积累。
117. 作为隐私敏感用户，我希望可以 `pin`、`cleanup`，或按任务选择仅保留状态与最终摘要，以便控制敏感内容留存。
118. 作为隐私敏感用户，我希望自动清理不触碰已经 Promotion 或 Integration 的最终目标文件，以便清理任务记录不会删除交付物。
119. 作为开发者，我希望解析、序列化和渲染继续拥有低层单元测试，以便快速定位纯逻辑错误。
120. 作为维护者，我希望 v1 验收测试通过真实 Pi RPC 与 Supervisor 行为完成，以便验证隔离、恢复、审批和交付而不依赖内部 mock。
121. 作为维护者，我希望 Pi 升级后同步调整扩展和集成测试，以便实现始终贴合当前 Pi 最新版本而不维护旧版本兼容层。
122. 作为维护者，我希望项目级 Role Profile 与 Bundle 的所有信任决定都有确认和审计记录，以便仓库不能自行提升子 agent 权限。
123. 作为维护者，我希望 Provider 缺失、候选不唯一、验证失败和协议不匹配都以明确 blocked/unsupported 结果表达，以便失败原因可操作。
124. 作为维护者，我希望默认值和上限可通过 Pi agent directory 下的用户/项目扩展配置调整，以便不同机器可以限制并发、预算和保留期而不改任务模型。

## Implementation Decisions

### 1. Pi host boundary

- v1 直接贴合当前 Pi 最新版本，不建立 Pi 多版本兼容矩阵，不保留旧 Pi CLI/API 分支；Pi 升级时同步更新扩展与集成测试。
- 扩展保持 Pi-native，不实现第二套模型运行时。**Executor** 是受 Supervisor 管理的 Pi RPC child process。
- `subagent` 与 `subagent_apply` 是面向模型的两个公开 Pi 工具；旧 `subagent` 参数和同步返回协议不作为兼容目标。
- 默认仅公开当前 Pi 工具注册和交互能力；工具参数 schema、结果 Card 和 Pi UI 交互必须以 Pi 当前 API 为准。

### 2. Supervisor and persistence

- 每个 Pi agent directory 对应一个按需启动的本地 **Subagent Supervisor**；使用 OS-local IPC，不使用网络端口。
- Supervisor 独立于父 Pi 会话；多个同一 Pi agent directory 的会话连接同一 Supervisor，但任务可见性由 **Task Scope** 限定为同一 agent directory 与 workspace identity。
- Supervisor 在没有 running 或 awaiting-approval 任务时，空闲 30 分钟后退出；suspended、queued 不保留 Executor 进程。
- 每个 Task Run 拥有独立持久 Pi session。Executor 通过 Pi RPC 控制；`pause` 先中止当前 Pi turn 并确认 session 落盘，再关闭 RPC 进程；`resume` 重新启动 RPC 进程并打开同一 session 与 Run Workspace。
- Supervisor 与 extension 在连接时交换协议和构建标识。不匹配时拒绝新任务；无活动任务则启动当前 Supervisor；有活动任务则不静默终止旧 Supervisor。
- Task Scope 内多个 Pi 会话可以读取和控制任务；所有 mutating 操作记录来源 session。
- 任务状态、session、日志、Recovery Evidence、worktree/staged artifact 引用、审批记录都由 Supervisor 持久化；在 Pi agent directory 下按 Task Scope 隔离，不写入项目工作区。
- 详细日志目录只允许当前 OS 用户访问；默认保留 14 天。支持每任务 `pin`、显式 `cleanup`、仅保留状态与摘要；自动清理不触碰已经 Promotion 或 Integration 的目标文件。

### 3. Delegated Task and Role Profile

- 一个 **Delegated Task** 由 Role Profile、Authority Policy、Workspace Strategy、Result Contract、Approval Policy、Capability Requirement、任务输入和预算共同描述。
- Role Profile 继续来自 Pi 的 Agent Markdown 发现机制；扩展校验角色专长、最大 Authority Policy/Side Effect、允许的 Capability Bundle/Workspace Strategy/Result Contract、允许的子角色、默认模型与预算。创建 Run 前强制 `allowedSubagents`、子角色对父角色的收窄约束、Side Effect 上限、Workspace Strategy 与 Result Contract 白名单；无效或过宽请求直接 blocked，不启动 Executor。
- Role Profile 与配置来自内置定义、Pi agent directory 的用户级配置，以及项目级 `.pi` 配置；项目级 Role Profile / Bundle 只有在活跃 Pi UI 中显式确认其确切内容摘要后才生效并写入审计，内容变化需重新确认；未确认、无效或未跟踪的项目配置不能静默扩大权限。相对资源路径只锚定可信配置目录，绝不回退到项目 cwd。
- Task 可指定具体需求与约束；缺省属性从 Role Profile 继承；Task 只能收窄 Role Profile 与父任务策略，不能扩大。
- 子角色默认不可使用 `subagent` 工具，默认最大委派深度 1；Role Profile 显式允许时最多 2，并由 Supervisor 强制校验。
- 子任务默认继承父模型与 thinking level；Role Profile 可声明允许模型集合和默认模型；Task 只能在集合及父级预算内收窄选择；Supervisor 记录实际模型，模型不可用时在启动前 blocked，不做静默未知回退。
- 内置代码角色为 scout、planner、reviewer、implementer；内置办公角色为 researcher、author、analyst。角色名称表达工作契约，不绑定特定 Provider。

### 4. Capability Bundles and Provider Registry

- **Capability Bundle** 是显式、具名、可审查的 Input Resource、Pi tools 和 Provider 集合；Executor 不继承 ambient Pi extensions、skills、MCP 或全局 PATH 程序。
- Bundle 来源为扩展内置、Pi agent directory 中的显式用户级配置，以及经活跃 Pi UI 显式确认内容摘要并记录审计的项目级配置；未确认、内容变化或无效的项目配置不贡献 Bundle/Provider。相对资源路径只相对于可信配置目录解析，不回退项目 cwd；只有被已启用 Bundle 引用的资源才能贡献 Provider。
- 内置逻辑 Bundle：`code-read`、`code-change`、`research`、`local-artifacts`。前两者服务代码角色，后两者服务办公角色；v1 不提供自动发送、上传或提交类内置 Bundle。
- **Provider Descriptor** 声明 Capability Requirement、格式/质量约束、验证方式、Side Effect、网络、凭证和成本要求；**Capability Probe** 在任务启动前确认当前可用性；**Provider Registry** 由 Supervisor 持有。
- Task 声明 Capability Requirement，不写死工具名。父 agent 在合格候选中选择 Provider；缺失候选时 `start` 返回 blocked；多候选未指定时返回候选清单并等待选择；恰好一个候选时 Supervisor 可自动选择并记录；Run 创建后 Provider 固定。
- 选定 Provider 只把其声明并获准的 Pi tools/resources 注入 child 的 Bundle 与工具 allowlist；不提供泛化的万能 Provider 调用工具；未选中的 Provider 工具不可见。
- Provider 代码视为用户安装的可信代码。Capability Bundle 与 Pi tool policy 用于限制任务误用和越权，不宣称提供 OS 级恶意代码沙箱；允许 shell 的能力必须同时受 Run Workspace 与策略约束，且不能把 `--tools` 当作文件系统隔离。

### 5. Execution, scheduling and lifecycle

- 每个新的 Task Run 创建新的 **Run Workspace**：代码使用从 Base State 建立的 Git worktree/branch；办公使用 staged artifact directory。重试创建新 Run/新 Workspace；suspended Run 的 resume 复用原 session 和原 Workspace。
- 状态集合：queued、running、awaiting-approval、suspended、completed、complete-with-limitations、blocked、failed、cancelled、timed-out、orphaned。
- 取消为终态：Executor 先收到正常终止信号，默认 5 秒宽限期后终止整个进程组；保留已有日志、部分输出与 Workspace；不自动交付或清理；cancelled 不能 resume。
- 默认不自动重试任何任务。失败、超时、取消、阻塞均保留原 Run 证据，重新执行必须创建新 Task Run。
- 默认调度预算：每 workspace 最多 4 个运行中 Executor、每 Supervisor 最多 8 个运行中 Executor；默认最大委派深度 1；同 workspace FIFO，多 workspace 轮转；suspended 与 awaiting-approval 不占并发名额。
- Supervisor 重启时仅当 Recovery Evidence 能相互验证时继续观察 running Run；否则标为 orphaned，不自动重跑，也不伪造恢复。
- 任务和 Run 的父会话离线不会导致暂停、取消或中断；父会话重连后通过 status/await 观察。
- 输出与日志不自动进入父模型上下文；Pi UI 可以显示非上下文通知；status/await 返回 Result Card。

### 6. Approval and Side Effects

- Side Effect 分为四个等级：read、isolated-write、controlled-delivery、external-action。read 不审批；isolated-write 只写 Run Workspace；controlled-delivery 和 external-action 需要 Approval Token。
- Approval Token 永不以文本形式返回给模型。只有用户在活跃 Pi UI 中确认 `subagent_apply` 或其他受控动作时，Supervisor 才内部生成绑定 Task Run、动作、目标、内容/参数摘要和过期时间的 Token，并立即消费。
- 无 UI、用户拒绝或无法确认时，动作保持 awaiting-approval；不得默认通过，也不得复用旧 Token。
- 审批请求跨父会话持久存在，直到用户确认/拒绝或任务取消，不设置请求过期时间；等待不因 await 超时或旧 TTL 消失，不自动批准或拒绝。Approval Token 在用户确认时才在 Supervisor 内部生成，绑定 Task Run、generation、动作、目标、参数摘要与短暂内部有效期，并在副作用执行边界校验后原子消费一次，永不返回模型或持久化原文。只有经过活跃父 Pi UI 会话注册/授权且非 Executor 后代或无关进程的调用者可以 approve/reject。
- 父 Pi 会话离线不改变等待审批状态；下一次交互会话可以查看并处理。
- v1 不内置外部发送、上传、提交、远程记录创建类 Role Profile 或 Bundle；仅保留通用 External Action 门和 Provider 扩展点。

### 7. Code delivery and review

- implementer 产出候选 commit，不能自行获得 Reviewed Commit。
- review 必须由独立 Task Run 和独立 Executor 完成；reviewer 绑定确切 commit identity、审查范围和验证证据；父 agent 显式发起 review，Supervisor 不自动派发。
- Integration 是受控 Side Effect，只接受审查通过的确切 Reviewed Commit；执行前验证目标分支、Base State、工作区是否干净；出现新提交、冲突或工作树不干净时 blocked，不自动 rebase、合并或强推。
- 每个 Run 的代码变更保存在独立 Run Workspace；失败、未审查或未集成的工作区按保留策略保留。
- 代码 Result Contract 包含候选 commit/Reviewed Commit、差异范围、验证命令/结果和审查结论；Result Validator 与 child 声明分离。

### 8. Office artifacts and validation

- author、analyst 在 staged artifact directory 工作，产物为 Staged Artifact；在 Promotion 前不覆盖用户目标。
- Promotion 前检查目标路径不存在或内容摘要等于 Base State；目标漂移时 blocked 并展示当前差异，重新确认后才能覆盖。
- Result Contract 必须包含产物路径、输入来源摘要、操作记录、验证证据、限制和状态；Result Validator 重新检查文件存在性、摘要、可打开/解析性和声明的不变量。
- 关键验证失败为 blocked；只有非关键且明确记录的限制才允许 complete-with-limitations；不将扫描 PDF、加密 PDF、格式保真等无法验证的情况伪装为 complete。
- 具体文档/表格/演示/PDF/OCR 能力只通过 Provider Registry 选择，不在 Role Profile 中写死工具名或程序名。

### 9. Tool API and results

- `subagent` 工具操作：`providers`、`run`、`review`、`start`、`status`、`await`、`list`、`pause`、`resume`、`cancel`、`pin`、`unpin`、`summary-only`；公开 schema 只暴露文档化的主参数，不保留旧 action/参数别名。`status`/`list`/`await` 是只读操作：只追加轻量 read audit，不改写 task.json 或删除状态；retention sweep 在启动、任务终态与变更动作上事件驱动运行，并有低频率后台检查。
- `subagent_apply` 工具操作：`promote`、`integrate`、`cleanup`；不暴露给普通 child Role Profile。
- `run` 是创建并等待的便捷动作；`start` 返回稳定 Task/Run ID；`await` 超时不取消任务；所有结果均可跨父会话读取。
- 下游任务通过 dependsOn 引用上游任务，接收 Result Card、结果引用、产物/commit 句柄与验证证据，不接收完整 stdout 或隐含上下文；上游未成功时下游不启动。
- Result Card 包含 Task/Run/状态、角色与 Provider、`providerView`（含独立 descriptor、probe 与可用性）、工作区引用（`sessionFile` 仅在此处）、仅包含显式 artifact/commit 句柄的 `result.references`、产物/commit 句柄、Result Validator 证据、限制、下一步动作和创建/更新时间；`sessionFile` 不进入依赖引用。Per-task `retentionDays`/`retentionMs` 显式覆盖优先于配置默认值，并受上限约束。
- 所有错误必须区分 blocked 原因（缺 Provider、候选不唯一、权限、Base State 漂移、验证失败等）、失败、取消和失联。

### 10. Verification and configuration

- v1 验收标准包括真实 Pi RPC 集成测试：显式工具/资源限制、pause/resume、worktree/review/integration、staged artifact/promotion、审批无 UI/token、Supervisor 重启/orphaned、Provider probe 选择。
- 测试使用确定性本地测试模型/Provider 替身，不依赖外部网络或 live 模型；live 调用仅作为显式启用的冒烟测试。
- 用户/项目配置可以调整并发、深度、预算、默认模型和保留期，但不能改变产品语义；优先级为环境变量覆盖 > agentDir 配置 > 默认值。配置只使用文档化主文件名与主键，不读取推测性别名。
- 内置角色的提示内容和默认 Bundle 随扩展版本发布；自定义 Role Profile 只能在其声明的最大能力内收窄。
- 每次 Pi 版本升级都必须更新扩展和真实 Pi RPC 集成测试，确保控制协议、工具策略、session、审批 UI 和资源加载行为仍然成立。

## Testing Decisions

### 外部行为标准

- 新行为测试以外部可观察行为为准：通过公开 Pi 工具调用，断言 Result Card、状态变化、审批交互、文件系统产物、Git 提交/worktree、任务持久化和进程恢复结果。
- 不测试私有函数、内部 IPC 消息实现细节、Registry 内部索引结构或某个 Provider 的临时缓存实现；这些实现可替换，测试只依赖外部契约。
- 所有错误需断言用户可理解的 blocked/failed/cancelled/orphaned 原因，不只断言 exit code 或字符串包含某个内部错误类。

### 唯一主要 seam

- 采用 Pi extension 的公开工具边界作为主要外部 seam：通过现有装配入口加载扩展，调用 `subagent` 与 `subagent_apply` 的公开工具执行。
- Seam 后面使用真实本地 Subagent Supervisor、真实 Pi RPC Executor、真实本地 IPC、真实持久 session、真实 Git worktree/staged artifact；测试模型与 Provider 使用确定性本地 fixture，不 mock Supervisor 或 Pi RPC。
- Provider 场景通过显式测试 Capability Bundle 注入确定性 Provider，在同一工具 seam 中验证 Registry、Probe、选择和工具注入；不为各内部模块增加独立行为 mock seam。
- 现有 agent discovery、frontmatter、line assembler 和渲染测试保留为纯单元测试，承担解析、序列化和显示细节测试，不替代端到端行为验证。

### 测试场景

- 工具注册与 schema：两个公开工具的 action/参数被 Pi 接受；旧参数协议不被当作新契约；工具结果不改变其他工具。
- Capability Bundle：未声明 Bundle 的 Pi extension、skill、MCP、PATH 程序不出现在 Registry 或 child allowlist；显式测试 Bundle 的资源可见；项目工作区文件/相对路径不会静默进入 Registry 或 child allowlist；项目级配置需显式确认/拒绝/审计记录，无效或未确认配置不生效；Probe 记录已检查资源证据。
- Provider：缺候选 blocked、单候选自动记录、多候选要求选择、Probe 失败不启动、Run 前后 Provider 固定、Provider 工具只在被选中时注入。
- Task lifecycle：run/start/status/await/list/cancel/pause/resume 状态转换；await 超时不取消；cancel 终止进程组且不可 resume；失败和取消不自动重试。
- Session/恢复：pause 关闭 RPC 后 session 可用，pause 无法确认时保持健康 running 而不改写为 failed；resume 使用同一 session 和 Run Workspace；Supervisor 重启能验证存活；无法验证时标为 orphaned；不自动重跑；awaiting-approval 保持 Supervisor 存活，仅剩 queued/suspended 时允许 idle 退出。
- 代码工作区：并行任务拥有不同 worktree/branch；Base State 变化阻断 Integration；reviewer 不能是 implementer 的同一 Run；Reviewed Commit 的审查绑定稳定，缺失/畸形/歧义审查结论 fail-closed，不形成 Reviewed Commit；多个批准审查导致 Integration 歧义 blocked；冲突/脏工作树 blocked。
- 文件工作区：author/analyst 只写 staged artifact；Promotion 前摘要检查；目标漂移阻断或重新审批；Result Validator 验证产物和限制；complete-with-limitations 仅在允许限制下出现。
- 审批：无 UI 保持 awaiting-approval 且跨旧 TTL 仍可确认；用户确认后内部 Token 只消费一次并绑定 Task/Run/generation/动作/目标/参数摘要；模型看不到 Token；拒绝后不执行；恢复/重试不能复用旧 Token；外部动作 Mock Provider 不能绕过门；Executor 后代、Provider 或其他进程不能自批；父 UI 可确认。
- 调度与 Scope：同 workspace FIFO、多 workspace 轮转、并发上限、暂停/等待释放名额、跨 Task Scope 不可见不可控制、同 Scope 多会话动作审计。
- 持久化与隐私：日志权限限制、14 天策略与每任务 retention 覆盖可验证、status/list 只读不改写 task.json、pin/cleanup/summary-only 行为、清理不删除已交付目标、长后台任务完成通知循环等待且不注入上下文。
- Pi 版本：测试固定当前支持 Pi 版本并运行真实 RPC 集成；不建立旧版本兼容测试矩阵，升级 Pi 时更新测试与实现。

### 现有测试的延续

- 现有 Pi API 装配替身作为注册和 schema 测试的 prior art。
- 现有临时目录 + environment override 的测试方式继续用于 Role Profile、Bundle 和 Provider fixture；所有测试不得读写真实用户 Pi 配置和 workspace。
- 现有行组装器测试继续验证长 JSON 分块和 flush 语义；新 RPC 事件解析器若复用它，不再把旧 `--mode json -p` 单次协议当作系统契约。

## Out of Scope

- Pi 多版本兼容层、旧 Pi CLI 参数兼容矩阵和旧 Supervisor 协议兼容。
- 另一个模型供应商运行时、嵌入外部 agent platform 或自行实现模型循环。
- 旧 `subagent` single/parallel/chain schema 和旧同步返回协议的兼容入口。
- 自动编排 swarm、Tower 式大规模 worker/reviewer 协调或自动派发 reviewer。
- 自动 merge、自动 rebase、自动解决冲突、强推目标分支。
- 自动发送邮件、上传云盘、提交网页表单、创建远程记录或内置高权限办公 operator。
- 任何以 PATH 程序名、特定文档引擎/PDF/OCR 工具名或当前机器安装情况定义的通用产品能力边界。
- 保证任意复杂 Office 格式、公式、合并单元格、批注、修订、媒体或加密 PDF 的无损往返；能力由 Provider 的质量约束与 Probe/Validator 表达。
- OS 级安全沙箱或恶意 Provider 代码隔离；Child 仍是当前用户权限下的 Pi 进程。
- 把子任务 usage 重新计入父 Pi session totals（若 Pi 当前 API 不提供可靠归属，显示为任务详情，不伪造汇总）。

## Further Notes

- 本 spec 使用 [`GLOSSARY.md`](../../GLOSSARY.md) 中的 **Code-First Orchestration**、**Delegated Task**、**Task Scope**、**Task Run**、**Suspended Run**、**Subagent Supervisor**、**Executor**、**Capability Bundle**、**Input Resource**、**Capability Requirement**、**Provider Descriptor**、**Capability Probe**、**Provider Registry**、**Role Profile**、**Authority Policy**、**Workspace Strategy**、**Run Workspace**、**Result Contract**、**Result Validator**、**Result Card**、**Approval Policy**、**Approval Token**、**Side Effect**、**Staged Artifact**、**Promotion**、**Reviewed Commit**、**Base State**、**Integration**、**External Action**、**Recovery Evidence**、**Orphaned Run** 等词汇；实现和测试不得用同义但含义不同的词替代。
- 架构决定记录在 `docs/adr/0001-detached-supervisor-and-pi-rpc-executor.md`、`docs/adr/0002-explicit-capability-bundles-and-provider-registry.md`、`docs/adr/0003-isolated-run-workspaces-and-controlled-delivery.md`。
- 本 spec 不依赖特定外部 agent CLI、Kimi 角色名或源码布局；借鉴的只是已在当前设计中独立成立的抽象原则。
- 本 spec 不要求首版实现所有外部办公 Provider；`local-artifacts` 的能力由显式 Provider Bundle 决定，缺 Provider 时返回 blocked，不临时安装依赖或猜测转换结果。
- 本 spec 的实现顺序可以按“真实 Pi RPC + Supervisor seam → 显式 Bundle/Provider → Run Workspace/交付 → 审批与恢复”拆分，但任何拆分都不得用 mock 替代最终 v1 的外部 seam 验收。

## v1 实现与验收状态

- 当前实现固定适配 `.pi-version` 中的 Pi 1.10.0；`scripts/check-pi-version.sh` 与 `.github/workflows/check.yml` 检查固定版本、shell 语法与当前 Pi 的真实 RPC 测试路径，Pi 升级时同步更新扩展、集成测试、文档和 `.pi-version`。
- 公开工具契约为 `subagent`（`providers`、`run`、`review`、`start`、`status`、`await`、`list`、`pause`、`resume`、`cancel`、`pin`、`unpin`、`summary-only`）与 `subagent_apply`（`promote`、`integrate`、`cleanup`）；旧 `single`/`parallel`/`chain` 协议与未文档化 action/参数别名已移除。
- 配置来自内置定义、Pi agent directory（Role Profile 的 `agents/*.md`、`subagent/config.json`、`subagent/bundles.json`、`models.json`）以及经显式确认内容摘要并写入审计的项目级 `.pi` 配置；未确认、内容变化或无效的项目配置不会静默扩大子 agent 权限，相对资源路径不锚定项目 cwd。
- `tests/v1-acceptance.test.ts` 通过公开工具 seam 使用确定性本地测试模型/Provider 组合代码与办公完整旅程，验证真实 Supervisor、真实 Pi RPC、持久 session、worktree/review/integration、staged artifact/promotion、审批、依赖、调度、恢复与保留行为；各 ticket 的场景测试继续保留。
