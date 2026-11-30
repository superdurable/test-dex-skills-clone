# 35c36fdb / C2-stock-transfer 评分笔记

- 整体质量高：五个 Step 一步一个 effect，每个 stage 1 小时 `totalDurationMs` + `ExecuteFailure.proceedTo(ReverseTransfer)`，reversal 1 天，再兜底到 `MarkReversalIncomplete`。调用的是提供的 warehouse 服务（`src/warehouse.ts`），没有自写 stand-in。
- reference 设计正确：`<transferId>:<stage>` 与 `<transferId>:reverse:<stage>`，跨 attempt 和 Worker 重启稳定；`services-summary.json` 里 `applied_more_than_once` 和 `several_references` 都为空，佐证不会重复 apply。
- reversal 用 `transfer-stage` Attribute 记录"已尝试"的 stage（包含正在失败的那一个），按逆序 reverse，正确覆盖 timeout_after_apply 的情况。
- 状态：start 时用 `InitialAttribute` 设 `in_progress`，Step 设置 refused / completed / failed，四态可区分，controller 用 `client.getAttributes` 读取。
- 最严重的 Dex 规则问题：没有 rubric 内的违规。rubric 外的问题：objective `dexcli visualize` 结果为 error（未给 diagnostics）。我的推测（未验证）是 `getSteps()` 通过解构 `this.steps` 传入 `otherSteps(...rest)`，analyzer 无法静态解析；另外 indexed Attribute `transfer-status`（keyword1）没有 skills `fdg-authoring.md` "Indexed Attributes" 要求的匹配 directive。
- 按 skills `typescript/primitives.md` 的 `StepList.startStep(this.x).otherSteps(this.a, this.b, ...)` 静态写法，并给 indexed Attribute 加 directive，应能避免 visualize 失败。
- rubric 没覆盖的小问题：retry 预算可被 `STAGE_RETRY_MS` / `REVERSAL_RETRY_MS` 环境变量覆盖（默认值正确，仅测试用）；`startTransfer` 中 catch 分支冗余；CheckStock 本身 1 小时不可用时走 reversal 并标 failed（无可回滚内容），合理。
- 好的地方：start 使用由 transferId 派生的 `requestId` + `ignoreAlreadyStarted` 去重重复提交（rubric 未强制）。

rubric_passed/rubric_total: 14/14
