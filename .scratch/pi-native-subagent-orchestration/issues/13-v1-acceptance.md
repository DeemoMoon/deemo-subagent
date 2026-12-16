# 13: v1 全链路验收与 Pi 版本更新保障

**What to build:** 在全部垂直切片完成后，组合代码与办公两条端到端场景，通过公开 Pi 工具 seam 验证真实 Supervisor、真实 Pi RPC、真实持久 session、真实 worktree/staged artifact、审批和恢复行为；使用确定性本地测试模型/Provider，不依赖网络或 live 模型。更新文档、README、GLOSSARY、ADR 和 spec，使实现与设计一致，并建立 Pi 最新版本升级时同步更新扩展与集成测试的检查流程。

**Blocked by:** 01: Pi RPC 最小端到端链路; 02: 后台任务控制与 Task Scope; 03: 显式 Capability Bundle、Provider Registry 与选择; 04: 暂停、恢复、取消与超时生命周期; 05: Approval Policy、Approval Token 与受控副作用; 06: 日常办公 Staged Artifact、Promotion 与 Result Validator; 07: 代码 Run Workspace、候选 commit 与独立审查; 08: Approval-gated Integration; 09: 任务依赖与结构化结果引用; 10: 调度预算、模型约束与队列公平性; 11: Supervisor 重启、协议不匹配与 orphaned 恢复; 12: 保留期、隐私、清理与摘要模式

**Status:** done

- [x] 真实 Pi RPC 集成测试组合代码实现/review/integration 与办公 artifact/promotion 两条完整旅程
- [x] 公开工具 seam 覆盖生命周期、审批、工作区、验证、依赖、调度和恢复的关键行为
- [x] 测试不依赖网络或 live 模型；CI、shell 检查和 Pi 版本更新检查可用
- [x] README、spec、ADR、GLOSSARY 与最终行为一致，旧一次性 API 文档不再作为契约
- [x] 所有前序 ticket 的验收标准在组合场景中通过，无新增产品行为

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
