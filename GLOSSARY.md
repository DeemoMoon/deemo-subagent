# Pi Subagent

用独立上下文完成前台委派的代码和本地资料任务；共享目标的最终变更由用户决定。

## Language

**Delegated Task**:
父 Pi 交给一个指定 **Role Profile** 的前台请求，生命周期不由其他会话接管。

**Role Profile**:
定义 **Delegated Task** 的职责、文件工具和工作区权限的命名角色。角色集由扩展固定；用户只能为其指定模型和思考档，不能新增角色或改工具。
_Avoid_: Model Provider

**Run Workspace**:
编码任务专有的工作区；它与父工作区隔离，并从已提交的 **Base State** 出发。
_Avoid_: 主工作区

**Base State**:
创建 **Run Workspace** 时选中的已提交版本，不含父工作区的未提交变更。

**Candidate Commit**:
保留在 **Run Workspace** 中、待用户检查和自行应用的代码结果，不是已交付或已审查的变更。
_Avoid_: Reviewed Commit, Integration
