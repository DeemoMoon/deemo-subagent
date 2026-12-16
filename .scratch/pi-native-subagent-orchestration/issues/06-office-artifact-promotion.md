# 06: 日常办公 Staged Artifact、Promotion 与 Result Validator

**What to build:** 交付 author/analyst 的日常办公本地路径：任务在独立 staged artifact directory 工作，记录输入与目标 Base State；Result Validator 独立检查产物存在性、摘要、可打开/解析性和声明的不变量。subagent_apply promote 经 Approval Policy 与 Base State 漂移检查后交付；目标已变化时 blocked 并展示当前差异，重新确认后才能覆盖；关键验证失败为 blocked，非关键限制明确记录后才允许 complete-with-limitations。

**Blocked by:** 03: 显式 Capability Bundle、Provider Registry 与选择; 05: Approval Policy、Approval Token 与受控副作用

**Status:** done

- [x] author/analyst 在独立 staged artifact directory 生成候选产物，Promotion 前不改用户目标
- [x] Result Validator 独立验证产物并写入 Result Card；child 自报完成不算完成
- [x] promote 使用 Approval Token，并检查目标不存在或摘要等于 Base State
- [x] 目标漂移、关键验证失败或限制违反任务要求时 blocked；非关键限制仅形成 complete-with-limitations
- [x] 端到端测试覆盖 staged artifact、漂移阻断、重新确认、验证失败和成功交付

## Comments

- Resolved on integration branch `feat/pi-native-subagent-orchestration` at `47b1d47b34bfda0a3532cf6c967c5e253258f022`; code-review findings fixed before closure.
