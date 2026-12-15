# subagent

给 [pi](https://pi.dev) 的 `subagent` 工具：把任务派发给**独立上下文**的子 agent。

三种模式：`single`（单任务）、`parallel`（多任务并发）、`chain`（顺序执行，用 `{previous}` 传上一次输出）。

本仓库是 pi 自带示例（`examples/extensions/subagent/`）的**维护副本**，
来源、版本与"本地改了什么"都记在 [`extensions/subagent/SOURCE.md`](extensions/subagent/SOURCE.md)。

## 仓库与部署的关系

**仓库是唯一真源；`~/.pi/agent/extensions/subagent/` 只是部署产物。**

```
本仓库 extensions/subagent/  ──bash scripts/sync-to-live.sh --apply──▶  ~/.pi/agent/extensions/subagent/
                                                                              ▲
                                                                    pi 只加载这里（/reload 生效）
```

- 不要直接改 `~/.pi/agent/extensions/subagent/`：没有版本控制，下次同步会被覆盖。
- 部署目录的文件顶部都有「真源在 …」注释，同步时一起过去。

## 部署

```bash
bash tests/run.sh                     # 28 个用例，约 1 秒，不 spawn 子进程
bash scripts/sync-to-live.sh          # dry-run：exit 0=一致 / 2=有差异
bash scripts/sync-to-live.sh --apply  # 备份 → 覆盖 → 逐文件校验 → 写 .deployed-from
# 然后在 pi 里 /reload
```

其它脚本：

| 脚本 | 用途 |
|---|---|
| `scripts/check-drift.sh` | 仓库 ⇄ 部署目录一致性检查（不一致 exit 1） |
| `scripts/pull-upstream.sh` | 从 pi 自带示例拉取上游版本（默认 dry-run） |
| `scripts/session-summary.sh` | 摘要 Pi 会话日志（供 retrospective 使用；默认读 `$PI_SESSION_FILE`） |
| `scripts/hooks/pre-commit` | 提交前跑测试（`git config core.hooksPath scripts/hooks` 启用） |

## 不在本仓库的东西

| 路径 | 内容 | 为什么不在 |
|---|---|---|
| `~/.pi/agent/agents/*.md` | agent 角色定义（frontmatter + 正文即 system prompt） | 本机配置/内容，不是扩展代码；`sync-to-live.sh` 不会碰它 |
| `~/.pi/agent/prompts/*.md` | 工作流提示模板（`/implement` 等） | 同上 |

要重建环境时，从上游 `examples/extensions/subagent/{agents,prompts}/` 复制，
再按 `SOURCE.md` 的「本地改动」一节把 `model:` 去掉（本机没配 Anthropic →
省略 model 时子 agent 继承派发会话的模型与 thinking level）。

## 用法

```text
用 subagent 让 scout 看一下这个仓库的测试结构
并行跑三个 worker：分别检查 a/、b/、c/ 目录
用 chain：先 planner 拆任务，再 worker 实现，最后 reviewer 检查（每一步用 {previous}）
```

参数：

| 参数 | 说明 |
|---|---|
| `agent` / `task` | 单任务模式 |
| `tasks` | 并行模式：`[{agent, task}, ...]` |
| `chain` | 链式模式：`[{agent, task}, ...]`，`task` 里可用 `{previous}` |
| `agentScope` | `user`（默认）/ `project` / `both`；项目级 = 最近的 `.pi/agents/` |
| `confirmProjectAgents` | 默认 `true`：项目级 agent 是仓库可控的，运行前先确认 |
| `cwd` | 子 agent 的工作目录（单任务模式） |

## 测试

```bash
bash tests/run.sh
```

| 文件 | 覆盖 |
|---|---|
| `tests/agents.test.ts` | frontmatter 解析（`tools` 字符串/数组两种写法、非法值丢弃）、缺字段跳过、只认 `.md`、向上查找最近 `.pi/agents`、`both` 时项目级覆盖同名用户级、三种 scope、`formatAgentList` |
| `tests/extension.test.ts` | 工具注册与 schema（三种模式 + scope）、description 关键字、`tool_result` 钩子把 `details.isError` 转成运行时错误、不影响其它工具；stdout 行组装器 `createLineAssembler`（半截 JSON 不提前解析、跨 chunk 不重复、`pending()` 尾巴）；截断/`[prev]`/半截输出证据的渲染 |

测试用 `PI_CODING_AGENT_DIR` 把"用户目录"指到临时目录，不读真实的 `~/.pi/agent/agents/`。

## 与上游示例的差异

上游 = pi 自带 `examples/extensions/subagent/`（当前 1.7.0）。代码层面只多 4 处 bug 修补 +
1 处行组装器提取（等价于上游 1.6+ 写法，只为了可测试），`agents.ts` 只多一行头注释。
逐条差异与理由见 [`extensions/subagent/SOURCE.md`](extensions/subagent/SOURCE.md)。

## 已知限制（来自上游）

- 子 agent 的用量不计入父会话 totals
- 单次/链式输出上限 50 KB / 2000 行；并行每任务独立 50 KB
- 并行最多 8 任务、并发 4
- `worker` 没有 `tools` 字段 → 拿到全部默认工具，其中包含 `subagent` 自身，**递归没有深度保护**
