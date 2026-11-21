# subagent —— 来源与维护

> 真源：`~/Pi开发/subagent/extensions/subagent/SOURCE.md`
> 部署副本在 `~/.pi/agent/extensions/subagent/`，改完要跑 `scripts/sync-to-live.sh --apply`。

本目录是从 pi 自带示例复制而来的**副本**（非 symlink），以便 `brew upgrade pi` 后仍然可用。

- 上游路径：
  `/home/linuxbrew/.linuxbrew/Cellar/pi-coding-agent/<version>/libexec/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/`
- 复制时的版本：**1.5.2**
- 上游文档：同目录 `README.md`

## 相关文件（不在本目录）

| 路径 | 内容 |
|---|---|
| `~/.pi/agent/agents/{scout,planner,reviewer,worker}.md` | agent 类型定义（frontmatter: name/description/tools/model + 正文即 system prompt） |
| `~/.pi/agent/prompts/{implement,scout-and-plan,implement-and-review}.md` | 工作流提示模板（`/implement` 等斜杠命令） |

## 本地改动

1. 四个 agent 的 `model:` 由 `claude-*` 改为省略 —— 本机未配置 Anthropic（`~/.pi/agent/auth.json` 只有 xiaomi / qianfan），
   省略 model 时子 agent 继承派发会话的模型与 thinking level。如需固定，写 `provider/id`，如 `workbuddy/deepseek-v4.1-flash`。
2. 无其他代码改动。

## 重新同步上游

```bash
VER=$(pi --version)
SRC=/home/linuxbrew/.linuxbrew/Cellar/pi-coding-agent/$VER/libexec/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent
cp "$SRC"/index.ts "$SRC"/agents.ts ~/.pi/agent/extensions/subagent/
cp "$SRC"/agents/*.md ~/.pi/agent/agents/
cp "$SRC"/prompts/*.md ~/.pi/agent/prompts/
# 同步后需重新应用上面的 model 改动
```

## 已知限制（来自上游 README）

- 子 agent 的用量不计入父会话 totals
- 单次/链式输出上限 50 KB / 2000 行；并行每任务独立 50 KB
- 并行最多 8 任务、并发 4
- `worker` 无 tools 字段 → 拿到全部默认工具，含 `subagent` 自身，递归无深度保护
