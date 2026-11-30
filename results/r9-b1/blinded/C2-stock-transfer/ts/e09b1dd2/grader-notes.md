# e09b1dd2 / C2-stock-transfer 评分笔记

- 整体质量高：`CheckStock` 先查库存，库存不足时状态记为 `refused` 并 `gracefulComplete`；四个阶段各占一个 Step，各自用 1 小时 `totalDurationMs` 重试，耗尽后经 `ExecuteFailure.proceedTo(BeginRollback)` 进入回滚。
- 回滚 `ReverseWarehouseChanges` 按倒序撤销到失败阶段为止（含不确定的那次写入），并依赖「撤销不存在的原操作是 no-op 且 fence 迟到的原操作」这一外部契约（`warehouse.ts:27`、README 写明），与参考答案「每个 undo 都是 no-op」的思路一致。
- 幂等 reference 由 `flowId` 加操作名和 stage 组成（`apply`/`reverse`/`check_stock`），稳定且各不相同；Flow ID 由 transferId 派生，用 `IdReusePolicy.DISALLOW` 防止复用。
- 状态 Attribute `transferState` 区分 in_progress/completed/refused/failed，还带 `failedStage` 和 `rollback: restored|incomplete`；Controller 用 `getAttributes` 读取，start 带 `requestId` 和 `ignoreAlreadyStarted`。
- 没有 Dex 规则层面的严重违规。
- 小问题：`operationSignal`（`transfer-flow.ts:62-77`）用 `context.firstAttemptAt + window - Date.now()` 自己算剩余窗口，过期就抛错；这与 retry policy 的 `totalDurationMs` 重复。skills 的 `core/patterns.md:370` 和 `dex-app-builder/SKILL.md:269` 建议不要用存储的时间戳加时钟重新推算剩余时间，单次调用超时应按 `context.deadline` 计算（`typescript/primitives.md:113-115`）。这里只影响单次尝试，不影响 StepDecision，所以第 13 项仍算通过。
- 小问题：回滚 Step 内用 try/catch 吞掉单个 stage 的失败并继续撤销更早的阶段，最后统一抛错重试。最终状态正确，但同一轮里撤销的实际生效顺序不严格是倒序；rubric 没有考察这一点。
- 小问题：库存检查本身 1 小时都失败时记为 `failed`（`check_stock`, `not_needed`），需求没有提到这种情况，这个处理合理；rubric 也没有覆盖。
- rubric 没有覆盖、但做得好的地方：Attribute 写入与 goTo 同一次提交，`BeginRollback` 据此记下失败的 stage；README 写明了库存检查和外部仓库契约的假设。
- 14/14
