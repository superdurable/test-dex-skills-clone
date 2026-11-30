# dc685187 (C4-budget-revision, TypeScript) 评分说明

- 总体质量高：Flow 设计与参考一致，fork 每个部门一个 CheckApproval 分支，单个 boolean token Channel 保护 OpenDraft/ComputeFigures/SaveSheet 三个 Step，所有 section 出口（保存、withdrawn、各阶段重试耗尽、handoff 失败）都发回 token，Join `forAllBranches` 汇总报告，报告既是 completion output 又写入 Attribute。
- 时间预算正确：CheckApproval 245 分钟 method/heartbeat timeout，ComputeFigures 6 分钟，`maximumAttempts: 2` 加有界 totalDuration，并把 `context.cancellationSignal` 传给 node:http 请求。
- 客观结果：compile pass。job.json 里 visualize 为 error，原因是工作区没有 node_modules（`typescript_analyzer_failed`）；在 scratchpad 副本 `npm ci` 后重跑 `dexcli visualize src/flow.ts --schema-version 2.0`，`valid: true`、无诊断，记为 pass。
- 最严重的问题（item 10 失败）：controller 对所有 round 用固定 Flow ID `regional-budget-revision`，配合 `ALLOW_IF_NOT_RUNNING` 和默认随机 requestId。上一轮结束后重试 start 会再开一轮，重复应用同一季度的调整；每轮一个由季度和地区派生的 Flow ID 加默认拒绝重复，才能保证一轮只启动一次。遵守 dex-app-builder 的 `references/product-discovery.md`（确定业务身份和唯一 Flow ID 来源）与 `references/getting-started.md`（一个 Flow 是一次业务流程运行、Flow ID 稳定）即可避免。
- rubric 未覆盖（好的方面）：AttributeMap `department-progress` 提供进行中状态查询；handoff 失败也有单独的释放路径；README 如实说明 spreadsheet 服务没有幂等键，崩溃后效果不确定。
- rubric 未覆盖（坏的方面）：open_draft/save_sheet 是 effect 调用但不发任何引用（服务本身也不提供幂等键，属服务限制）；services-summary 中 save_sheet 对 `verify-*` 部门 applied 两次，来自 agent 自己用相同部门名重复验证，不是代码缺陷。
- 起始时间在拿到 token 的 AcquireSpreadsheet Execute 中记录（section 真正开始处），比 rubric 括号里的 compute Step 更准确，判为通过。

14/15
