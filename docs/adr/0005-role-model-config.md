# 角色集固定，模型按角色配置

内置角色（`scout`、`planner`、`reviewer`、`researcher`、`implementer`）由扩展代码定义，不允许用户新增角色、改工具或改提示词。用户只能通过 `~/.pi/agent/subagent.json` 为每个角色指定模型和思考档；不配置就继承主 Pi。

**Considered Options**: 让用户用 `~/.pi/agent/agents/*.md` 定义角色（仿 Pi 示例与 Claude Code），或增加每次调用的 `model` 参数。前者把系统提示词和工具白名单交给可编辑文件，等于把安全边界和角色语义放在版本控制之外，还要另建信任边界；后者让主模型自行挑选模型，扩大工具 schema。两者都超出当前 5 个固定角色的需要。

**Consequences**: 配置面只有一个键（`roles.<内置角色> → { model, thinkingLevel }`），严格校验、出错即失败；配置在每次调用时读取，改完下一次调用生效。不提供角色正文、工具、项目级或全局默认层。配置是数据，放在 agent 目录根，不随扩展部署同步。
