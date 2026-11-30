# 91bd1dce 评分说明（C5-supplier-confirmation, Java）

- 整体质量：高。一个等待 Step `AwaitSupplierAnswer` 用 `Wait.anyOf` 组合 confirm、decline、buyer cancel 三个 Channel 和 48h Timer；Execute 按 confirm > decline > cancel 顺序检查 `getConditionResults`，都为空时推断 Timer，符合 item 2 新增的推断规则（三者都是 `forOne`，且没有 WaitFor failure route）。
- 结果写在 `po-outcome` Attribute，同时作为完成输出；controller 用 `getAttributes` 读取，不把 RPC 成功当结果。
- fulfilment 调用只在 `HandOverToFulfilment.execute` 中，传 PO number；有 retry policy（8 次、30 分钟）和 `onExecuteFailureProceedTo(RecordHandOverFailure)` 失败路由。services-log 只有一次 applied，没有重复。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（rubric 未覆盖）：RPC 先读 `outcome` 判断是否已决，但在 Execute 决定前到达的迟到消息仍返回 "ACCEPTED"，调用方需再读状态才知道结果（README 已说明）；关闭后的 RPC 失败被 HTTP handler 统一转成 500，而不是更明确的业务响应。
- `RecordHandOverFailure` 把 hand-over 失败记为 CONFIRMED + HAND_OVER_FAILED，合理但需要人工跟进，没有告警路径。
- visualize 有两个 `start_input_unresolved` warning，因为 `PurchaseOrderRequest` 在单独文件中，不影响正确性。
- rubric 漏掉的：没有检查 controller 是否等待或读取完成输出 vs Attribute 的一致性；也没有考察初始 Attribute 通过 `StartFlowOptions.addAttribute` 设定这种做法（本解正确）。
- 技能指引：本解已遵循 deferred-choice 模式的要点（单一等待 Step、AnyOf 声明顺序决定优先级、副作用放在 Execute），无需额外指引。

13/13
