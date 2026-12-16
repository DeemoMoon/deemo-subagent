# 显式 Capability Bundle 与 Provider Registry

子任务既不能静默继承用户环境中的任意扩展、技能和 MCP，也不应把某台机器上恰好存在的程序写死为产品能力。我们决定由 **Capability Bundle** 显式声明可注入的资源与工具，由 **Provider Descriptor** 和 **Capability Probe** 描述并验证当前可用实现，再由 **Provider Registry** 生成合格候选。父 agent 在获授权候选中选择 Provider；选定后把该 Provider 的具体 Pi tools/resources 注入 child，不允许 ambient 继承或运行时静默换 Provider。

**Considered Options**: 使用 child Pi 的默认发现和全局工具集合；在 Role Profile 中写死可执行文件名称；向 child 暴露一个泛化的万能 Provider 调用工具。显式 Bundle 和具名 Provider 让任务保持工具无关，同时保留选择权和可审计性。

**Consequences**: Provider 必须有可验证 descriptor 和 probe；缺能力、候选不唯一或选择失效时在创建 Run 前返回 `blocked`。更换 Provider 必须创建新的 Task Run；新增工具链只需增加或替换 Provider 实现。

**Implementation**: 内置逻辑 Bundle 为 `code-read`、`code-change`、`research`、`local-artifacts`，Registry 由内置定义、Pi agent directory 下的显式用户级配置（`subagent/bundles.json`）以及经活跃 Pi UI 显式确认内容摘要并写入审计的项目级 `.pi` 配置构造；未确认、内容变化或无效的项目配置不生效，也不扫描 ambient extensions/skills/MCP/PATH。相对资源路径只锚定可信配置目录，不回退到项目 cwd。选中的 Provider 通过 child Pi 的 `--tools` 与显式 `--extension`/`--skill`/输入资源注入，不存在万能 Provider 工具；Probe 在创建 Run 前执行并记录已检查资源与可用性证据；Result Card 以 `providerView` 呈现 descriptor、probe 与可用性。
