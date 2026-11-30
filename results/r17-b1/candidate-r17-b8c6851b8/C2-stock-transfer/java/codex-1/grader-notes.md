# 95dc970f / C2-stock-transfer 评分说明

- 总体质量高：start Step `CheckSourceStock` 先查库存，不足时 `gracefulComplete` 并把 `transfer-state` 置为 REFUSED；四个 stage 各自一个 Step，`totalDuration` 1 小时，耗尽后经 `onExecuteFailureProceedTo(BeginReversal)` 进入 `ReverseTransfer`（1 天 retry），结束时 `forceFail`。
- reference 为 `<flowId>:<operation>`，撤销用 `<original>:reverse` 并带 `original_reference`，跨 attempt 和 Worker 重启都稳定；`services-summary.json` 显示没有重复 apply、没有一 key 多 reference。
- 调用的是提供的 HTTP 仓库服务（`WarehouseClient.java`），没有自写 stand-in；查询 `get_stock` 也在 Execute 中，没有 WaitFor。
- 没有发现 Dex 规则违规。Step 代码不用时钟或随机数；唯一 Attribute 已在 `PersistenceSchema` 声明。
- 设计亮点（rubric 未覆盖）：`BeginReversal` 从 Attribute 读出失败的 stage，只撤销到失败的那一步（含失败步本身，以覆盖 timeout_after_apply）；用 heartbeat 记录已确认的撤销，retry 时跳过；查库存耗尽 retry 时单独标记 FAILED 而不做撤销；撤销耗尽时区分 `Reversal.UNCONFIRMED`。
- 小瑕疵（不扣分）：`ReverseTransfer` 某个撤销失败时 catch 后继续撤销更早的 stage（TransferFlow.java:290-296），失败路径下撤销顺序不再严格倒序，可能短暂出现源仓与目标仓同时持有货物；最终状态一致，因为每个撤销都幂等且相互独立。
- 小瑕疵：撤销进行中 status 仍为 IN_PROGRESS（用 `reversal` 字段区分），可读但不如单独状态直观；controller 的 start/status 也要求 `DEX_TEST_SERVICES_URL`，无害。
- rubric 遗漏：没有考察撤销失败时是否继续保持倒序，也没有考察查库存 Step 自身 retry 耗尽时的处理（本解答做得好）。
- 无失败项，因此没有需要引用的 skill 指引。

14/14
