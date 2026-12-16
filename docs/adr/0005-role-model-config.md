# 角色集固定，模型按角色配置

内置角色（`scout`、`planner`、`reviewer`、`researcher`、`implementer`）由扩展代码定义，不允许用户新增角色、改工具或改提示词。角色配置文件是 Pi agent 目录根的 `subagent.json`，只接受模型和思考档。角色没有配置时继承主 Pi；只配置模型时不传父级思考档。

**Considered Options**: 让用户用 `~/.pi/agent/agents/*.md` 定义角色（仿 Pi 示例与 Claude Code），或增加每次调用的 `model` 参数。前者将角色提示词和工具白名单交给扩展代码之外的配置，需要定义额外的信任规则；后者让主模型自行挑选模型，扩大工具 schema。两者都超出当前 5 个固定角色的需要。

**Consequences**: 角色配置只接受 `roles.<内置角色> → { model, thinkingLevel }`，严格校验、出错即失败；配置在每次调用时读取，改完下一次调用生效。任务并发限制由 ADR 0006 单独决定。不提供角色正文、工具、项目级或全局默认层。配置是数据，放在 agent 目录根，不随扩展部署同步。
