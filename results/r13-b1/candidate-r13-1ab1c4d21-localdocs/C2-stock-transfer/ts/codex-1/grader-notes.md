# 0cfe3133 / C2-stock-transfer 评分笔记

- 总体质量高：检查库存、四个阶段、回滚各自独立 Step，`ExecuteFailure.proceedTo` 路由清楚；reference 为 `flowId:runId:stage`，回滚 reference 为 `<original>:reverse`，稳定且互不相同；`transfer-progress` Attribute 区分 in_progress / completed / refused / failed，并在 start 时作为 InitialAttribute 写入；controller 用 `startFlow` + `getAttributes` 读同一 Flow ID。services-summary 无重复 apply。
- 最严重的 Dex 规则问题（item 13 失败）：手写的 `checkRetryWindow`（`Date.now()` 对比 `context.firstAttemptAt + windowMs`）重复了 retry total duration。在 `ReverseWarehouseChanges` 的循环中逐个 reversal 前检查（`warehouse-transfer-flow.ts:260-261`），会在预算内开始的 attempt 中途中止，把本可完成的回滚记为 incomplete。
- 同一 guard 在 stage Step 与 `CheckSourceStock` 的 execute 开头（`:99`、`:122`）只阻止新 attempt，锚定 Dex 打的 `firstAttemptAt`，属于结果等价，仅记录不扣分。
- 回滚循环遇到单个 reversal 失败仍继续调用更早的 reversal（`:262-267`），单次 attempt 内顺序不严格，但每个 reversal 幂等、重试会整体重来，判定可接受。
- 回滚包括失败的那个阶段本身（覆盖 timeout_after_apply 已生效的情况），比仅回滚"已确认完成"的阶段更安全，rubric 未单独奖励这一点。
- 额外的好设计：库存检查失败走 `RecordStockCheckFailure` 显式 failed；回滚超出 1 天时记录 `referencesToVerify` 供人工对账；`executeMethodTimeoutMs` 和 HTTP 10s 超时约束单次调用。rubric 未覆盖这些。
- 可商榷点：stage 状态在上一个 Step 的 execute 里预写下一个阶段（`pendingStage`），BeginRollback 依赖该约定推断失败阶段，耦合较隐式但正确。
- objective：compile pass；job.json 的 visualize 为 `error`（visualizeFiles 为空，workspace 已无 node_modules，无法按 `--typescript-compiler` 重跑），记为 skipped；agent 自己生成的 `.local/renderings/WarehouseTransferFlow.json` 显示 `valid: true`。
- 若遵循 skill 中"retry total duration 只在 attempt 失败后检查、从不中止正在运行的 attempt"以及"不要手写重复 method timeout / retry total duration 的 deadline"的 anti-pattern 指引，删掉 `checkRetryWindow` 即可避免 item 13 失败。

13/14
