# 子任务的等待、停滞与执行时限

问题：如何防止前台子任务无限占用父 Pi 和并发槽位，又不因固定短时限打断一个正在正常工作的任务？本笔记保留改造前的证据和建议。已采纳的约定见 [spec.md](spec.md)，现在的行为见 [README](../../README.md#运行时限)。

## 本项目：90 秒的来历与影响

- Git `1cdb5a3`（Pi RPC read-only tracer）已经有 `RPC_RUN_TIMEOUT_MS = 90_000`；`a365134` 原样采用 `DEFAULT_RUN_TIMEOUT_MS = 90_000`；`7f5aeb7` 改为前台直接派发时沿用。所查提交和现存相关 ADR 未说明为何是 90 秒，也没有按任务难度或模型的耗时数据支撑这个值。
- 在改造前基线 `890cb17`，`extensions/subagent/index.ts` 在得到并发槽位后启动总时限，覆盖认证、子 Pi 和候选提交；`extensions/subagent/runner.ts` 还有同一环境变量控制的运行计时。它们都不因活动续期。超时会向子进程组发 `SIGTERM`，未退出则在约 1 秒后发 `SIGKILL`。超时路径保留已观察到的 usage，但不返回已有部分回答。子 Pi 使用 `--no-session`，本扩展没有在同一上下文续跑的接口。
- 上一轮审查：两次首次调用均在工具调用落盘后约 **90.02 秒**返回 `timed-out`，均已有子模型用量；重试使用同模型 `openai/gpt-6.2-sol` 和 `high`，两份完成结果约 **87.18 秒**后入会话。以父会话 JSONL 的调用和结果入档时间估计，不是精确网络或子进程计时。无法据此断定首次是哪一步拖慢，也不能用这一轮估算 P95。

## Claude Code：无活动时限，不是固定运行窗口

- [Agent SDK：Handle slow or stalled API responses](https://code.claude.com/docs/en/agent-sdk/typescript#handle-slow-or-stalled-api-responses) 明确说 `CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS` 是子任务停滞看门狗；默认通常 `600000`（10 分钟），流看门狗开启时随 `CLAUDE_STREAM_IDLE_TIMEOUT_MS` 提高。每个流事件重置计时。真正停滞才中止子任务并通知父级，后台子任务失败时附已有部分结果。模型请求的流空闲时限是另一层，不等于整个子任务的最长运行时间。
- [子任务的前台/后台运行](https://code.claude.com/docs/en/sub-agents#run-subagents-in-foreground-or-background) 和 [Agent SDK 的等待行为](https://code.claude.com/docs/en/agent-sdk/subagents#choose-whether-claude-waits-for-subagents)：主会话默认可把子任务放后台，稍后收到完成结果。 [Resume subagents](https://code.claude.com/docs/en/sub-agents#resume-subagents) 记录可续跑的子任务保留上下文，`maxTurns` 到限会标结果为 partial；不是所有内置角色都会返回可续跑 ID，用户明确停止的任务也不会自动续跑。

## Codex：只结束 `wait_agent` 这一轮等待

- [官方 subagents 文档](https://developers.openai.com/codex/subagents) 描述可检查运行中的子线程。以 OpenAI 官方源码 `dd903e6e6dda366c9d1c2346b0e0e3459146a4e0` 为准：[工具规格](https://github.com/openai/codex/blob/dd903e6e6dda366c9d1c2346b0e0e3459146a4e0/codex-rs/core/src/tools/handlers/multi_agents_spec.rs#L309-L336) 显示 v1 等终态、超时回空状态，之后终态仍会通知；v2 等信箱活动或用户中途输入。
- [v2 handler](https://github.com/openai/codex/blob/dd903e6e6dda366c9d1c2346b0e0e3459146a4e0/codex-rs/core/src/tools/handlers/multi_agents_v2/wait.rs#L52-L109) 将 `tokio::time::timeout` 套在活动订阅上，超时返回 `timed_out`，不停止子线程；窗口从配置取值。不要把某个版本的等待默认值当成整个子任务的时限。[配置参考](https://developers.openai.com/codex/config-reference) 另有模型 SSE 空闲时限和重试，独立于 `wait_agent`。

## 本机 Kimi CLI 2.10.1：短等待、长执行上限、保留部分成果

- 来源是 `kimi --version` 及其 pnpm shim 指向的安装包 `@moonshot-ai/kimi-code/dist/main.mjs`，SHA-256 `da09d35f0136d592501b1a20e028aca59961bd3daed4ea48c18412eda5686f76`。这是本机该构建的行为，不外推其他版本。未启动在线模型。
- 实验性 `WaitFor`（bundle L209465、L209562 附近及 `WaitForInputSchema`）可等 **1–90 秒**，等待超时返回仍运行的任务，不取消它们；中断等待也不停止任务，完成后另有通知。
- `Agent` 自身的执行时限（L151982、L152135、L152667–152721）：默认 **7,200,000 ms（2 小时）**，可经 `KIMI_SUBAGENT_TIMEOUT_MS` 覆盖，`0` 不安装执行计时。到限先发中止信号，默认给 5 秒收尾，尽量返回已有部分文本；`Agent.resume` 支持用已有 agent ID 继续而非默认新建（L147555–147561、L152489 后的 `launch`）。

## 实施前的建议

1. **保留前台，不引入后台调度或恢复协议。** Codex/Kimi 的等待和执行分离适用于可继续运行的任务；Pi 可以借鉴“等待久了不等于失败”，但不必复制后台。
2. **长时间等待先提示，真正无进展才取消。** 90 秒若保留，先用作软提醒。执行期按实际模型流事件和工具进展刷新无活动计时；只看到进程存在、心跳、重复快照或 UI 不刷新，都不能证明模型在推进或真的卡死。认证/启动可以独立计时，另可保留显式可配置的总时限，防止一直有事件但任务无限循环。
3. **必须取消时，尽量保留可用部分文本并标为 partial，保留 usage；不自动重跑。** 这不能追回已经消耗的 token，也拿不到尚未流出的内容，但比仅返回 `timed-out` 更有用。照旧不暴露推理或原始工具结果，不把未完成编码当成候选提交。
4. **先量耗时，再定默认值。** 记录认证/首事件/最后一次实质活动/终态的时间戳和停止原因（不记录内容）；按任务种类、模型和思考档看正常任务尾部耗时及事件间隔。用确定性 fixture 验证连续输出超过旧阈值仍完成、无事件会终止、慢尾部结果不被软提醒截断、取消仍释放槽位。180 秒只能是临时操作预算，不是从一次重试得出的最佳默认值。
