# subagent：前台 Pi 子任务

一个 Pi 扩展，一次工具调用启动一个真正的子 Pi。父 Pi 等待结果并负责取消；没有 Supervisor、后台队列、恢复协议或自动交付。适用版本见 [`.pi-version`](.pi-version)，当前实现用 POSIX 进程组与 Git worktree。

## 用法

可先在独立 Pi 窗口试用仓库里的扩展，不修改本机部署：

```bash
pi -e "$PWD/extensions/subagent/index.ts"
```

不要在同一个 Pi 中同时加载仓库版本和已部署的同名 `subagent`；试用时可用 `--no-extensions -e ...` 只加载这个扩展。

工具只有两个参数，`role` 可省略：

```json
{"role":"scout","task":"找出会话保存的入口，列出相关文件"}
```

| 角色 | 工作方式 |
|---|---|
| `scout`（默认） | 在父 Pi 当前目录只读探索代码 |
| `planner` | 只读分析需求和实现步骤 |
| `reviewer` | 只读审查代码或任务里提供的 diff |
| `researcher` | 只读查阅本地资料 |
| `implementer` | 从父仓库已提交的 `HEAD` 创建独立 detached worktree。只能修改该 worktree；有可提交变更时由扩展生成候选 commit |

`implementer` 从提交创建 worktree，**不复制父工作区里的未提交或未跟踪文件**。结果给出候选 commit、基准 commit 和 worktree 路径。可在父 Pi 中用 Git 查看候选 diff 后交给 `reviewer`，或从候选 worktree 启动另一个 Pi 阅读该版本。扩展不 cherry-pick、不改目标分支，也不替用户交付。没有可提交变更时只返回任务报告，不伪造 commit。

## 模型配置

角色集合固定在扩展代码里，用户只能为每个角色指定模型和思考档。配置文件是 `~/.pi/agent/subagent.json`（跟随 `PI_CODING_AGENT_DIR`），**不在扩展目录内**，所以部署升级不会覆盖它。

```json
{
  "roles": {
    "reviewer": { "model": "workbuddy/deepseek-v4.1-flash", "thinkingLevel": "high" },
    "scout":    { "model": "workbuddy/deepseek-v4.1-flash" }
  }
}
```

- 文件不存在等于全部继承主 Pi 的模型和思考档。
- `model` 必须是 `provider/model-id`，通过主 Pi 的模型 Registry 解析；找不到模型或没有凭据就在启动子进程前失败。
- 配置了模型但没写 `thinkingLevel` 时，不继承主 Pi 的档位，改用该模型自己的默认档。
- 只写 `thinkingLevel` 而不写 `model` 时，模型仍继承主 Pi，只改档位。
- 未知键、未知角色、格式错误会让这次调用明确失败，不会被静默忽略；配置在每次调用时读取，改完下一 次调用即生效，不需要 `/reload`。

## 执行与收尾

- 父 Pi 直接启动 `pi --mode json -p --no-session`。子 Pi 默认使用当前模型和 thinking level，也可由上面的配置按角色覆盖；父 Pi 的模型 Registry 解析本次请求的凭据，传入子进程环境。不会复制完整认证库、OAuth refresh token、父会话或扩展配置。只在外部扩展里注册的自定义模型传输不在支持范围内。
- 子 Pi 使用临时配置目录和临时启动目录，禁用 ambient 扩展、MCP、技能、模板和项目上下文；这样 Pi 的启动迁移也不会触碰父项目配置。只显式加载受约束的 `read`、`grep`、`find`、`ls` 文件工具；`grep`/`find` 使用父 Pi agent directory 的 Pi 管理版 `rg`、`fd` 的精确路径，子 agent 缺少其中任一个时明确失败，不回退到 `PATH`。搜索参数显式排除 `.git`，搜索工具默认不跟随符号链接。没有 shell 工具，子进程使用受限 `PATH`，worktree Git 调用使用固定系统路径和隔离的全局 Git 配置。这些工具和进程策略不是 OS 沙箱。
- 父 Pi 的取消信号会结束工具对认证结果的等待、终止正在运行的 Git 操作和子进程组；Pi 的认证 API 不提供取消信号，因此内部认证若已启动可能在后台完成。默认 90 秒总时限（可设 `PI_SUBAGENT_RUN_TIMEOUT_MS`），覆盖认证、worktree 创建、模型运行和候选提交。父进程突然退出时，子 Pi 从专用管道的 EOF 收到关闭信号。没有后台重试或持久子会话。
- 正常收尾时清理临时配置。新建的编码 worktree 留给用户检查或取回变更，包括失败后的部分成果。确认不需要时，用户可用 `git worktree remove <路径>`；不会自动删除旧系统的任务数据或 worktree。

## 验证与部署

```bash
bash scripts/check-pi-version.sh
bash tests/run.sh
```

测试使用真实 Pi 父子进程、本地确定性模型与 Pi 搜索工具 fixture、临时 Git 仓库，不访问在线模型。覆盖只读派发、能力隔离、Git 元数据搜索排除、角色模型覆盖与配置校验、超时、取消、父进程退出和候选 commit。部署是单独操作：`bash scripts/sync-to-live.sh` 仅报告差异，显式 `--apply` 才备份并同步。换版前先结束旧版后台任务；新版不会接管或清理它们。

- [架构决策：前台子任务](docs/adr/0004-foreground-subagents.md)
- [架构决策：角色模型配置](docs/adr/0005-role-model-config.md)
- [维护与文件布局](extensions/subagent/SOURCE.md)
- [术语](GLOSSARY.md) · [变更记录](CHANGELOG.md)
- [历史：Supervisor 版规格](.scratch/pi-native-subagent-orchestration/spec.md)；实现见 Git 历史 `0e8f854`。
