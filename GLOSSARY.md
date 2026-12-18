# Pi Subagent

用独立上下文完成前台委派的代码和本地资料任务；共享目标的最终变更由用户决定。

## Language

**Delegated Task**:
父 Pi 交给一个指定 **Role Profile** 的前台请求，生命周期不由其他会话接管。

**Task Progress**:
**Delegated Task** 执行期间的可观察状态，区分任务所处阶段与观察到的子 Pi 工具调用，不是完成百分比或模型推理记录。

**Task Usage**:
**Delegated Task** 在其独立子会话中消耗的模型 token 与费用汇总，包含输入、输出、缓存读写和派生的缓存命中率。

**Task Queue**:
已接受但尚未开始运行的 **Delegated Task** 集合；排队中的任务不启动子 Pi，可被取消。

**Task Result**:
**Delegated Task** 结束时的最终状态与产出；编码任务的产出可包含 **Candidate Commit**。

**Role Profile**:
定义 **Delegated Task** 的职责、文件工具和工作区权限的命名角色。角色集由扩展固定；用户只能为其指定模型和思考档，不能新增角色或改工具。
_Avoid_: Model Provider

**Task Defaults**:
用户为所有 **Delegated Task** 设定的默认模型和思考档，不属于任何单个 **Role Profile**，也不同于父 Pi 当前的选择。

**Run Workspace**:
编码任务专有的工作区；它与父工作区隔离，并从已提交的 **Base State** 出发。
_Avoid_: 主工作区

**Base State**:
创建 **Run Workspace** 时选中的已提交版本，不含父工作区的未提交变更。

**Candidate Commit**:
保留在 **Run Workspace** 中的代码结果；生成候选不等于完成审查或应用。
_Avoid_: Reviewed Commit, Integration
