# subagent —— 来源与维护

> 真源：`~/Pi开发/subagent/extensions/subagent/SOURCE.md`
> 部署副本在 `~/.pi/agent/extensions/subagent/`，改完要跑 `scripts/sync-to-live.sh --apply`。

本目录是从 pi 自带示例复制而来的**副本**（非 symlink），以便 `brew upgrade pi` 后仍然可用。

- 上游路径：
  `/home/linuxbrew/.linuxbrew/Cellar/pi-coding-agent/<version>/libexec/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent/`
- 复制时的版本：**1.5.2**（2026-11-22 已按 1.7.0 复核：除下述本地改动外，仅剩 agent `model:` 差异）
- 上游文档：**不在本目录**，在上游路径同级的 `README.md`（即上面那个目录下的 `README.md`）。
  本目录旁边的 `README.md` 是本仓库自写的维护说明，不是上游功能文档。

## 相关文件（不在本目录）

| 路径 | 内容 |
|---|---|
| `~/.pi/agent/agents/{scout,planner,reviewer,worker}.md` | agent 类型定义（frontmatter: name/description/tools/model + 正文即 system prompt） |
| `~/.pi/agent/prompts/{implement,scout-and-plan,implement-and-review}.md` | 工作流提示模板（`/implement` 等斜杠命令） |

## 本地改动

1. 四个 agent 的 `model:` 由 `claude-*` 改为省略 —— 本机未配置 Anthropic（`~/.pi/agent/auth.json` 只有 xiaomi / qianfan），
   省略 model 时子 agent 继承派发会话的模型与 thinking level。如需固定，写 `provider/id`，如 `workbuddy/deepseek-v4.1-flash`。
2. `index.ts` 的四处**代码修补**（这些 bug 在**上游 1.7.0 示例里全部仍然存在**，`pull-upstream.sh --apply`
   之后要手工重放；测试 `bash tests/run.sh` 会盯着前三条）：
   - **半截 stdout 不再静默丢弃**：`processLine` 的 `JSON.parse` 失败时存进
     `SingleResult.unparsedOutput`（以前直接 return），进失败证据链
     （`getFailureEvidence` 的 `Unparsed output` 行）并在展开态单独显示一行；
     exit 0 但一条 event 都没解析出来时判 `failed`——以前会变成
     `completed + (no output)` 的空成功。
   - **`stopReason === "length"` 不再当纯成功**：删掉 `stopReason !== "end"`
     这个死条件（pi 的 `StopReason` 没有 `"end"`），单任务/并行/链式视图统一标
     `[truncated]`，给模型的并行汇总行显示 `completed (truncated)`。
   - **chain 预览不再删 `{previous}`**：显示成 warning 色的 `[prev]`，否则
     「实发是 `… <上一步输出>`、显示却是 `…`」，调试时容易误判。
   - **SIGKILL 后加最终兜底**：`abort` 时 SIGTERM → 5s 后 SIGKILL → 再 2s 强制
     `finish`。不可中断（D state）的子进程以前会让 Promise 永挂，整个 tool call 卡死。
3. **stdout 行组装抄回上游 1.6+ 的写法**（拷贝基准 1.5.2 落后了一版）：原来是每个 chunk 都
   `buffer += data; buffer.split("\n")` 重扫整个缓冲，一条大 JSON（`message_end` 带长输出）
   被拆成很多 chunk 时会退化成 O(n²)。现在只重扫「新到的这段 + 未完成的尾巴」。
   这段被提成导出的 `createLineAssembler()`，好让测试不 spawn 子进程也能钉住
   （`pull-upstream.sh --apply` 会覆盖成上游的内联写法，功能等价、测试会红，按需重提）。
4. 测试 19 → 28（前三条的显示/证据行为 + 行组装器）。

**故意没改**的（评审提了但不属于 bug）：

- `--thinking` 只在 agent 没写 `model` 时传递。上游 `README.md` 明确文档化了这条
  「`model` 省略时才继承模型与 thinking level」，改它属于改设计（agent 固定模型
  却继承主会话 high 档，可能反而烧钱）。
- `resolveAgent` 的 `cwd` 不校验逃逸：`task` 本身就是 LLM 写的，pi 的 `read`/`bash`
  也接受绝对路径，威胁模型内；真正的边界是 project agent 的确认门。

## 重新同步上游

```bash
VER=$(pi --version)
SRC=/home/linuxbrew/.linuxbrew/Cellar/pi-coding-agent/$VER/libexec/lib/node_modules/@earendil-works/pi-coding-agent/examples/extensions/subagent
cp "$SRC"/index.ts "$SRC"/agents.ts ~/.pi/agent/extensions/subagent/
cp "$SRC"/agents/*.md ~/.pi/agent/agents/
cp "$SRC"/prompts/*.md ~/.pi/agent/prompts/
# 同步后需重新应用上面的 model 改动 + 四处代码修补 + createLineAssembler 提取
```

## 已知限制（来自上游 README）

- 子 agent 的用量不计入父会话 totals
- 单次/链式输出上限 50 KB / 2000 行；并行每任务独立 50 KB
- 并行最多 8 任务、并发 4
- `worker` 无 tools 字段 → 拿到全部默认工具，含 `subagent` 自身，递归无深度保护
