# bf0f87ca / C2-stock-transfer 评分说明

- 整体质量高：每个阶段一个 Step，各自 1 小时 `executeRetry.totalDurationMs`，耗尽后 `ExecuteFailure.proceedTo(BeginRollback)`；回滚 Step 24 小时重试，结束时 `forceFail`；调用的是提供的 warehouse 服务（`src/warehouse.ts`），没有自写替身。
- reference 设计正确：`${flowId}:${stage}` 和 `${flowId}:${stage}:reverse`，跨重试和 Worker 重启都稳定；回滚包含失败的那个阶段（处理 timeout_after_apply），services-summary 没有重复 apply。
- 状态用 `transfer-state` Attribute（start 时用 `InitialAttribute` 写入），四种状态可区分，另带 `failedStage` 和 `rollback: restored|unconfirmed`；controller 用 `startFlow` + `getAttributes`，同一个 Flow ID。
- 最严重的 Dex 规则问题（第 13 项不通过）：`advance()` 和 `BeginRollback` 用上一个 Step 里 Worker 本地的 `Date.now()` 算出 `deadlineAt` 放进下一个 Step 的输入（`src/transfer.ts:76,228`）；`operationSignal` 在过期后拒绝新尝试，并用 `AbortSignal.timeout(deadlineAt - Date.now())` 截断正在进行的请求（`src/transfer.ts:79-88`）。重试预算本应只交给 retry policy 的 total duration 加失败路由；这个守卫以 Worker 时钟为锚，还会截断运行中的尝试，属于 clock judgment 明确判失败的情形。
- 回滚顺序：某个撤销失败时代码 `continue` 去撤销更早的阶段，下一轮再补（log 中 remove 的撤销超时后先撤 dispatch 再重复 remove）。最终状态仍复原，所以第 5 项判通过，但瞬时故障下不再是严格的逆序；rubric 没覆盖这种情况。
- 用 heartbeat 值（`getLastHeartbeatValue`）记录已撤销的阶段，可以接受，但对幂等的撤销调用来说属于多余的复杂度。
- rubric 没覆盖的优点：stock check 失败有单独的失败路由（`StockCheckFailed`）；controller 用请求内容哈希作 `requestId`、`IdReusePolicy.DISALLOW`，冲突时返回 409；README 说明了检查与扣减之间没有原子预留的限制。
- 客观检查：job.json 里 visualize 为 `error` 且 `visualizeFiles` 为空，视为结果缺失；我在 scratchpad 副本里 `npm ci` 后跑 `dexcli visualize src/transfer.ts --schema-version 2.0`（dexcli v1.48.0），`valid: true`，没有 diagnostics，副本已删除。
- 能避免失败的 skill 指引：SKILL.md 关于 retry total duration 的说明（Dex 只在尝试失败后检查预算，从不停止运行中的尝试），以及 typescript/primitives.md 的「调用自己的 timeout 用 `context.deadline.getTime() - Date.now()` 来定」；按这两条只用 retry policy 和 `context.deadline` 就够了，不需要自算的 `deadlineAt`。

rubric_passed/rubric_total: 13/14
