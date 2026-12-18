# subagent：前台 Pi 子任务

一个 Pi 扩展：通过校验和准备后，每次委派直接启动一个子 Pi。父 Pi 等待结果并负责取消；没有 Supervisor、后台队列、恢复协议或自动交付。适用版本见 [`.pi-version`](.pi-version)，当前实现用 POSIX 进程组与 Git worktree。

## 用法

可先在独立 Pi 窗口试用仓库里的扩展，不修改本机部署：

```bash
pi --no-extensions -e "$PWD/extensions/subagent/index.ts"
```

不要在同一个 Pi 中同时加载仓库版本和已部署的同名 `subagent`。

- **首次使用：** 运行 `/subagent-set`，从 Pi 的可用聊天模型中选一个共享默认模型，再选该模型支持的思考档。弹窗显示五个角色及各自的模型和思考档，可保留继承或单独覆盖。用方向键移动、`Enter` 确认，模型列表可以键入筛选；模型只支持 `off` 时，角色和手动任务可用 `Tab` 切换继承或显式覆盖。选「Save settings」才保存，`Esc` 返回或退出。父 Pi 当前值只用于首次预选。
- **手动运行：** 父 Pi 空闲时输入 `/subagent`，选择角色、输入任务并确认；也可直接输入 `/subagent 找出会话保存入口`。可以只改本次模型和思考档，运行后按 `Esc` 只取消这次子任务。最终报告加入当前父会话，不自动触发父模型回复；全新的会话按 Pi 原有规则到第一条普通用户或助手消息才写入磁盘。
- **非交互使用：** 先在下方配置文件中填写 `defaults`，再使用 `subagent` 工具；不会弹窗。

工具接受必填的 `task`（非空、最多 16,000 字符且不含 NUL），以及可选的 `role`（默认 `scout`）、`model` 和 `thinkingLevel`：

```json
{"role":"scout","task":"找出会话保存的入口，列出相关文件","model":"provider/model-id","thinkingLevel":"low"}
```

| 角色 | 工作方式 |
|---|---|
| `scout`（默认） | 在父 Pi 当前目录只读探索代码 |
| `planner` | 只读分析需求和实现步骤 |
| `reviewer` | 只读审查代码或任务里提供的 diff |
| `researcher` | 只读查阅本地资料 |
| `implementer` | 从父仓库已提交的 `HEAD` 创建独立 detached worktree。只能修改该 worktree；有可提交变更时由扩展生成候选 commit |

`implementer` 从提交创建 worktree，**不复制父工作区里的未提交或未跟踪文件**。生成候选后，结果给出候选 commit、基准 commit 和 worktree 路径。可在父 Pi 中用 Git 查看候选 diff 后交给 `reviewer`，或从候选 worktree 启动另一个 Pi 阅读该版本。扩展不 cherry-pick、不改目标分支，也不替用户交付。没有可提交变更时只返回任务报告，不伪造 commit。

## 并行与排队

父模型可以在同一轮发出多个 `subagent` 调用；独立任务适合并行，依赖前一步结果的任务保持串行。每个调用仍只运行一个角色和一个任务，并分别返回自己的进度和结果，父 Pi 负责综合。

每个父 Pi 会话默认最多同时保留 6 个未结束任务（运行中加排队中），其中最多 3 个同时运行，其余按到达顺序排队，进度显示为 `queued`。超过 6 个时，新调用直接失败并提示等待已有任务完成。排队中的调用可以取消，不会启动子 Pi。

## 运行进度与结果

未被其他扩展接管时，Pi 用默认调用头显示工具名和传入参数；本扩展只自定义结果区。运行中显示当前阶段和子 Pi 的文件工具调用；等待子 Pi 且没有调用正在进行时，显示最近结束的一次调用（如果有）。单次工具调用失败不等于整个任务失败。结束时，最终结果替换进度；展开结果可看多行报告、模型和思考档（如果有）。

进度快照和已解析模型的最终结果都带有模型标识 `model`、实际生效的思考档 `thinkingLevel` 以及可选的 `usage`。`usage` 汇总子 Pi 所有 assistant 消息的 `input`、`output`、`cacheRead`、`cacheWrite`、`totalTokens` 和 `cost`；其中 `input` 是 Pi Usage 的未缓存输入 token，总输入为 `input + cacheRead + cacheWrite`，`cacheHitRate` 为 `cacheRead / (input + cacheRead + cacheWrite)`（0–1，无法计算时省略）。运行中随子 Pi 的 usage 事件实时更新。子 agent 的消耗通过 Pi 的 `pi.appendUsage` 计入父会话统计。

进度不包含搜索表达式、子工具输出或模型推理，扩展也不保存逐步轨迹。接管渲染的扩展可读取 Pi 原生工具事件，见 [进度数据接口](extensions/subagent/SOURCE.md#进度数据接口)。

## 配置

角色集合固定在扩展代码里；配置文件是 `~/.pi/agent/subagent.json`（跟随 `PI_CODING_AGENT_DIR`），**不在扩展目录内**，所以部署升级不会覆盖它。示例中的 `provider/model-id` 代表主 Pi 模型 Registry 中可用的模型标识。

```json
{
  "defaults": { "model": "provider/model-id", "thinkingLevel": "low" },
  "roles": {
    "reviewer": { "model": "provider/model-id", "thinkingLevel": "high" },
    "scout":    { "thinkingLevel": "low" }
  },
  "limits": {
    "maxTasks": 6,
    "maxConcurrency": 3
  }
}
```

- `defaults.model` 和 `defaults.thinkingLevel` 都必须设置。文件缺失或有效配置没有 `defaults` 时，只提示设置，不启动子任务。`/subagent-set` 保存时保留已有角色覆盖和并发限制；空白或损坏的文件会明确报错，不会自动重置。
- `model` 和 `thinkingLevel` 各自按 **本次任务覆盖 → 角色配置 → 子任务默认值** 回退。父 Pi 之后切换模型或思考档不影响已保存的默认值。
- `model` 必须是 `provider/model-id`。只校验本次选中的模型及其凭据：不存在或没有凭据时，在启动子进程前报错，不回退。
- `thinkingLevel` 可选 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。选出的档位会按最终模型的能力收敛；不支持思考的模型使用 `off`。
- `limits.maxTasks` 是未结束任务总数上限，`limits.maxConcurrency` 是同时运行数上限；默认分别为 6 和 3，必须为正整数且并发数不能超过总数。
- 未知键、未知角色、格式错误会让这次调用明确失败，不会被静默忽略；配置在每次调用时读取，改完下一次调用即生效，不需要 `/reload`。

## 执行与收尾

- 父 Pi 直接启动 `pi --mode json -p --no-session`。子 Pi 使用上面规则选出的模型和思考档；父 Pi 的模型 Registry 解析本次请求的凭据，传入子进程环境。不会复制完整认证库、OAuth refresh token、父会话或扩展配置。只在外部扩展里注册的自定义模型传输不在支持范围内。
- 子 Pi 使用临时配置目录和临时启动目录，禁用 ambient 扩展、MCP、技能、模板和项目上下文；这样 Pi 的启动迁移也不会触碰父项目配置。所有角色都可用受约束的 `read`、`grep`、`find`、`ls`，只有 `implementer` 可用 `edit`、`write`；`grep`/`find` 使用父 Pi agent directory 的 Pi 管理版 `rg`、`fd` 的精确路径，子 agent 缺少其中任一个时明确失败，不回退到 `PATH`。搜索参数显式排除 `.git`，搜索工具默认不跟随符号链接。没有 shell 工具，子进程使用受限 `PATH`，worktree Git 调用使用固定系统路径和隔离的全局 Git 配置。这些工具和进程策略不是 OS 沙箱。
- 父 Pi 的取消信号会结束工具对认证结果的等待、终止正在运行的 Git 操作和子进程组；Pi 的认证 API 不提供取消信号，因此内部认证若已启动可能在后台完成。默认 90 秒总时限（可设 `PI_SUBAGENT_RUN_TIMEOUT_MS`），覆盖认证、worktree 创建、模型运行和候选提交。父进程突然退出时，子 Pi 从专用管道的 EOF 收到关闭信号。没有后台重试或持久子会话。
- 正常收尾时清理临时配置。新建的编码 worktree 留给用户检查或取回变更，包括失败后的部分成果。确认不需要时，用户可用 `git worktree remove <路径>`；不会自动删除旧系统的任务数据或 worktree。

## 验证与部署

```bash
bash scripts/check-pi-version.sh
bash tests/run.sh
```

测试使用真实 Pi 父子进程、本地确定性模型与 Pi 搜索工具 fixture、临时 Git 仓库，不访问在线模型。覆盖首次设置、手动运行、工具隔离、模型与思考档覆盖、并发与取消、实时进度、usage、父进程退出和候选 commit。终端键盘用例在 Linux 上使用 util-linux 的 `script`。`bash scripts/sync-to-live.sh` 只报告差异；指定 `--apply` 且有差异时才同步，并在存在已部署的 `index.ts` 时先备份。从旧 Supervisor 版切换前，先结束旧版后台任务；前台版不会接管或清理它们。

- [架构决策：前台子任务](docs/adr/0004-foreground-subagents.md)
- [架构决策：显式设置子任务默认值](docs/adr/0009-required-task-defaults.md)
- [架构决策：有界并行与逐调用结果](docs/adr/0006-bounded-parallel-subagents.md)
- [架构决策：子任务 usage 与父会话统计](docs/adr/0007-subagent-usage.md)
- [维护与文件布局](extensions/subagent/SOURCE.md)
- [术语](GLOSSARY.md) · [变更记录](CHANGELOG.md)
- 历史：Supervisor 版的实现、规格和已关闭工单保存在 Git 提交 `0e8f854`；原规格可用 `git show 0e8f854:.scratch/pi-native-subagent-orchestration/spec.md` 查看。
