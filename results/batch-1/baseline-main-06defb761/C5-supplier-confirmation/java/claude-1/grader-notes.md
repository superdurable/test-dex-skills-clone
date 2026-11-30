# 02ac1ffc 评分笔记

- 整体质量：设计正确、完整。一个等待 Step 用 `AnyOf(confirmations, declines, buyerCancellations, Timer)`，Execute 先查 `hasTimerFired`，确认优先于拒绝；履约在单独 Step 中用 `flowId-fulfilment` 作幂等键；结果同时写 Attribute 和完成输出；controller 处理 `FlowNotActiveOrNotFoundException`。
- 唯一失分（item 2，owner 规则）：48 小时被做成构造参数 `answerWindow`，集成测试 `PurchaseOrderFlowIntegTest.java:15,22` 把它缩短到 10 秒来测超时路径。机制本身正确，但按 owner 规则 deadline 项不通过。
- 最严重的 Dex 规则问题：无硬违规。RPC 读 `outcomeStatus` 再决定是否 publish 是非隔离读，但最终决定仍只由等待 Step 做一次，不影响正确性。
- rubric 未覆盖：`dexcli visualize` 失败（两个 Step 缺 `dex:group` / `dex:explanation`，见 job.json），属于 FDG 2.0 规范问题；Timer 分支用 `forceComplete` 而非 `gracefulComplete`，单 Step 下等价，按完成计。
- 可避免失败的 skill 指引：`core/timer.md:26`（SkipTimer 让待触发 Timer 立即触发，用于测试）和 `core/testing.md:37`（"Fire and skip Timers. Verify the business deadline"）——测试应保留 48 小时并用 SkipTimer，而不是把业务时长参数化后缩短。

12/13
