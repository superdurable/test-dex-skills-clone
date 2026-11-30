# C2-stock-transfer / bc50d368 评分笔记

- 总体质量高：每个 stage 一个 Step（`src/transfer-flow.ts:109-178`），1 小时 `totalDurationMs` 重试，`ExecuteFailure.proceedTo` 路由到按逆序串联的 Reverse* Step（1 天重试），最后 `MarkTransferFailed` 以 `transfer-status=failed` 结束；refused 在任何写入前判定。
- reference 为 `<transferId>:<operation>`，reversal 另用 `<ref>:reversal` 并带 `originalReference`，跨 attempt 和 Worker 重启稳定，且每个操作不同。
- 失败 stage 本身也会被 reverse（可能在超时前已生效），依赖 `reverseOperation` 在原操作未生效时为 no-op，这一假设在 `src/warehouse.ts:12-17` 明确标注，与 reference 设计一致。
- 最严重的 Dex 规则问题：无。Step 代码无时钟或随机数，外部调用只在 execute，Attribute 都在 persistence schema 中声明。
- rubric 未覆盖的优点：reversal 1 天仍失败时路由到 `RecordReversalIncomplete`（状态 failed + detail 说明需人工处理），避免 run 以失败留下未知状态；controller 用 `requestId` + `ignoreAlreadyStarted` 去重重试的 start，并对同 ID 不同内容的请求报冲突；附带集成测试覆盖超时后已生效、库存不足两种场景。
- rubric 未覆盖的小问题：reversal 未完成与正常 failed 共用同一个 status 值，只能靠 `transfer-detail` 区分；`CheckSourceStock` 重试耗尽走 `MarkTransferFailed`，detail 文案写“已 reverse 所有已完成 stage”，略有误导但无副作用；Flow type 用 `TransferFlow`，比 `StockTransferFlow` 稍泛但仍是领域名。
- 无失败项，无需额外 skill 指引。

14/14
