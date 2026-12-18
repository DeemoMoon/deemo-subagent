# 前台 Pi 子任务：维护说明

本目录是扩展真源，`~/.pi/agent/extensions/subagent/` 是部署产物。只适配仓库 `.pi-version` 固定的 Pi 版本。通过校验和准备的 `subagent` 调用运行一个一次性 `pi --mode json -p --no-session` 子进程；没有 Supervisor、持久任务协议或自动交付。

用户配置不放在本目录：子任务默认值、角色覆盖和并发限制写在 `~/.pi/agent/subagent.json`（跟随 `PI_CODING_AGENT_DIR`）。这份文件是数据，不是产物，同步脚本不碰它；读写与校验集中在 `config.ts`。

| 文件 | 职责 |
|---|---|
| `index.ts` | 注册 `subagent` 工具和两个交互命令；共用角色分派、模型解析、任务队列、进度、结果与 usage 记账 |
| `config.ts` | 严格校验、读取和保存 `subagent.json`；按字段解析模型和思考档的优先级 |
| `commands.ts` | 子任务设置弹窗、手动派发确认和运行时取消界面 |
| `task.ts` | 工具和手动入口共用的任务长度与文本校验 |
| `runner.ts` | 生成临时模型配置、链接 Pi 管理的 `rg`/`fd`、派发子 Pi、从 JSON 事件提取动作、结果和 usage、终止进程组 |
| `child-tools.ts` | 仅显式加载到子 Pi；注册受路径约束的文件工具，以 Pi 管理的 `rg`/`fd` 绝对路径搜索并排除 `.git`，用专用管道感知父进程退出 |
| `worktree.ts` | 从已提交的父 `HEAD` 创建隔离工作区并保留候选 commit，不应用候选 |

## 默认界面

扩展不定义 `renderCall` 或 `renderShell`，使用 Pi 默认调用头和外框。`renderResult` 读取 `details`：进度状态显示当前阶段、动作和 usage；终态时显示状态、角色、候选信息、模型和思考档（如果有）。折叠正文最多 240 字符，展开正文保留换行；usage 以输入、输出和缓存命中率显示。没有结构化状态时回退到文本 `content`。这只影响渲染，不改变事件或父模型收到的结果。

手动 `/subagent` 在弹窗显示进度，不发出工具调用事件；终态作为 `customType: "subagent-result"` 的父会话消息加入上下文，不启动新模型轮次、不附带进度轨迹。

## 进度数据接口

筛选 Pi 的 `tool_execution_update` 与 `tool_execution_end` 事件（`toolName === "subagent"`），按父工具的 `toolCallId` 区分调用。每次更新都用 `partialResult.details` 替换整个进度快照，不需要累积：

```json
{
  "role": "scout",
  "status": "running",
  "phase": "child",
  "model": "testfixture/tracer-model",
  "thinkingLevel": "off",
  "recent": { "tool": "grep", "target": "src", "status": "completed" },
  "usage": {
    "input": 18,
    "output": 10,
    "cacheRead": 12,
    "cacheWrite": 0,
    "cacheHitRate": 0.4,
    "totalTokens": 40,
    "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
  }
}
```

排队中的快照为 `{ "role": "scout", "status": "queued", "phase": "queued" }`；取得槽位后状态变为 `running`。

- `status`：进度快照为 `queued` 或 `running`；最终结果为 `completed`、`failed`、`cancelled` 或 `timed-out`。
- `model` 和 `thinkingLevel`：本次子任务使用的模型标识和实际生效的思考档。两项分别按本次任务覆盖、角色配置、子任务默认值的优先级解析，再按所选模型支持的档位收敛。
- `usage?`：所有 assistant 消息的累计 usage；进度中随子 Pi 事件实时更新，最终结果中为整次子任务汇总。包含 `input`（未缓存输入 token）、`output`、`cacheRead`、`cacheWrite`、`totalTokens`、`cost` 和派生的 `cacheHitRate`（0–1）；总输入为 `input + cacheRead + cacheWrite`；没有可用 usage 时省略。
- `phase`：`queued`（等待并发槽位）、`preparing`（准备与认证）、`creating-worktree`、`child`（子 Pi 启动或运行）、`creating-candidate`。
- `current?`：当前尚未结束的文件工具调用（`{ tool, target? }`）；并发时取最近开始且仍未结束的一项。Pi 在工具预检查前发出开始事件，因此该字段不表示操作已经通过校验。
- `recent?`：最近结束的一次文件工具调用（同样字段，另有 `status: "completed" | "failed"`）。单个工具调用的状态不代表任务结果。`current` 和 `recent` 只出现在 `child` 阶段，`target` 是经过筛选的相对路径提示，不表示该路径已通过文件工具校验。更新不转发原始工具参数、子工具结果或消息流。
- 每个调用独立返回自己的结果，扩展不汇总并行调用；父 Pi 在同轮结果到齐后综合。
- 结束时用 `tool_execution_end.result` 替换进度。扩展返回的最终 `details` 含 `role`、终态 `status`（`completed`、`failed`、`cancelled`、`timed-out`）和可选的 `output`、`reason`、`model`、`thinkingLevel`、`usage`、`worktree`、`candidate: { commit, base, worktree }`。若调用在执行前被 Pi 拒绝，结束事件可没有扩展的 `details`。扩展不附带进度轨迹；父模型接收的是最终结果的 `content`。
- 子任务有 usage 时，扩展通过 `pi.appendUsage({ kind: "subagent", provider, model, usage, note: role })` 记入父会话统计；工具结果顶层不重复返回 `usage`，避免父会话重复计数。

## 升级与同步

升级 Pi 时先核对 CLI 选项、模型配置与认证解析、JSON 事件以及工具钩子，再运行 `bash tests/run.sh` 的真实父子进程验收。部署检查和同步脚本共同读取 `scripts/runtime-files.sh` 中的运行文件清单；不会迁移或清理 Supervisor 版数据。子 Pi 的工作目录必须保持临时目录，避免 Pi CLI 启动迁移作用于父项目。
