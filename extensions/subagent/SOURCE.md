# 前台 Pi 子任务：维护说明

本目录是扩展真源，`~/.pi/agent/extensions/subagent/` 是部署产物。只适配仓库 `.pi-version` 固定的 Pi 版本。一次父工具调用运行一个一次性 `pi --mode json -p --no-session` 子进程；没有 Supervisor、持久任务协议或自动交付。

用户配置不放在本目录：模型和思考档写在 `~/.pi/agent/subagent.json`（跟随 `PI_CODING_AGENT_DIR`）。这份文件是数据，不是产物，同步脚本不碰它；`config.ts` 是唯一读取它的地方。

| 文件 | 职责 |
|---|---|
| `index.ts` | 唯一公开工具 `subagent`；角色、模型选择、结果与父会话取消 |
| `config.ts` | 读取并严格校验 `~/.pi/agent/subagent.json`：只允许给内置角色指定模型和思考档 |
| `runner.ts` | 生成临时模型配置、链接 Pi 管理的 `rg`/`fd`、直接派发子 Pi、汇总 JSON 事件、终止进程组 |
| `child-tools.ts` | 仅显式加载到子 Pi；注册受路径约束的文件工具，以 Pi 管理的 `rg`/`fd` 绝对路径搜索并排除 `.git`，用专用管道感知父进程退出 |
| `worktree.ts` | 从已提交的父 `HEAD` 创建隔离工作区并保留候选 commit，不应用候选 |

升级 Pi 时先核对 CLI 选项、模型配置与认证解析、JSON 事件以及工具钩子，再运行 `bash tests/run.sh` 的真实父子进程验收。部署检查和同步脚本共同读取 `scripts/runtime-files.sh` 中的运行文件清单；不会迁移或清理 Supervisor 版数据。子 Pi 的工作目录必须保持临时目录，避免 Pi CLI 启动迁移作用于父项目。
