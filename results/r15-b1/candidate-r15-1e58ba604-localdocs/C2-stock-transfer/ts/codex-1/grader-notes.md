# bdeb6d1a / C2-stock-transfer 评分说明

- 整体质量高：CheckStock 先读库存，不足时 `gracefulComplete` 并写 `refused`；四个阶段各一个 Step，各自 1 小时 `executeRetry` 和 `ExecuteFailure.proceedTo(BeginReversal)`；ReverseTransfer 用 1 天重试，按逆序撤销失败阶段及其之前所有阶段，最后 `forceFail` 并写 `failed`。
- reference 为 `warehouse-transfer:<transferId>:<runId>:<stage>`，撤销为原 reference 加 `:reverse`，跨重试和 Worker 重启稳定；services-summary 里没有重复应用或多 reference 的业务键。
- 调用的是提供的 warehouse 服务（`src/warehouse.ts`），没有自写替身；所有写操作都在 Execute 中，唯一的 WaitFor 是固定 10 秒 Timer。
- 客观检查：job.json 的 visualize 为 `error`，原因是评测环境缺少 `typescript` 依赖（`typescript_analyzer_failed`），不是代码问题。我在 scratchpad 副本里 `npm ci` 后重跑，`tsc --noEmit` 通过，`dexcli visualize --schema-version 2.0` 结果 `valid: true`，只有一个 `start_input_unresolved` warning，因此记为 pass。
- 最严重的 Dex 规则问题：无。
- 小问题（rubric 未覆盖）：ReverseTransfer 某个撤销失败时会 `continue` 去撤销更早的阶段，故障下撤销顺序可能不是严格逆序；由于每个撤销独立且幂等，最终库存和账本仍会还原，不影响结果。
- 小问题：BeginReversal 或 ReverseTransfer 遇到意外状态时直接 throw，run 可能以 `in_progress` 状态失败；只在内部不变量被破坏时出现。
- rubric 漏掉的优点：用 heartbeat 记录已确认的撤销，减少重复调用；CheckStock 重试耗尽时走 RecordStockCheckFailure 标记 `failed`；controller 用确定的 `requestId` 和 `IdReusePolicy.DISALLOW` 对重复 start 去重；撤销前加了 settle Timer，处理被取消的 HTTP 请求。
- 不需要额外的 skill 指导来避免失败（没有失败项）。

14/14
