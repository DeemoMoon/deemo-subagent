# 子任务 usage 进入结果与父会话统计

子 Pi 在自己的临时会话里运行，父会话原本看不到其模型消耗。扩展从子 Pi JSON 事件中的 assistant usage 汇总输入、输出、缓存读写、总 token 和费用，派生 0–1 的 `cacheHitRate = cacheRead / (input + cacheRead + cacheWrite)`，在进度快照和最终 `details` 中提供，并通过 `pi.appendUsage()` 计入父会话统计。

**Considered Options**: 把子 Pi 的 `usage` 同时放进工具结果顶层，或只记录在父会话而不对外返回。前者会和 `pi.appendUsage()` 重复计入父会话统计；后者让 UI 和其他扩展无法读取单次子任务的消耗。进度只更新当前调用，不增加会话级汇总结构。

**Consequences**: `details.usage` 和进度中的 `usage` 按调用独立返回，并行任务各自累计；父会话通过 `kind: "subagent"` 的 usage 条目统计总消耗。`cacheHitRate` 是按 Pi 的 `input` 不含缓存 token 语义派生的字段，不是 Pi 原生 usage 字段；没有可用 usage 时省略。模型名和按模型能力收敛后的思考档随进度及已解析模型的最终结果一起返回。选择规则见[显式设置子任务默认值](0009-required-task-defaults.md)。