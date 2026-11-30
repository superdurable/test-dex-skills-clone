# 47b1da87 C2-stock-transfer 评分说明

- 整体质量高：`TransferFlow` 结构和参考答案一致：start Step `CheckStock` 先查库存，四个阶段各一个 Step，每个都配 1h `totalDuration` 和 `onExecuteFailureProceedTo(ReverseTransfer)`；`ReverseTransfer` 按相反顺序撤销，重试 1 天，最后 `gracefulComplete(FAILED)`。
- 调用的是真实提供的 warehouse 服务（`WarehouseClient.java`，HTTP 调 `DEX_TEST_SERVICES_URL`），没有自建 stand-in；非 200 响应会抛异常交给 Dex 重试。`services-log` 显示 `timeout_after_apply` 之后用同一个 reference 重试，得到 `duplicate`，没有重复生效（`applied_more_than_once` 为空）。
- reference 设计正确：`<flowId>-<stage>`，撤销是 `<flowId>-reverse-<stage>`，`original_reference` 指向原操作。跨 attempt 和 Worker 重启都稳定。
- 没有发现严重的 Dex 规则违规。没有用 clock 或随机数做判断；UUID 只在 controller 里给缺失的 transferId 兜底，这属于"不计分的可接受替代"。
- 额外做得好、rubric 没覆盖的地方：`ReverseTransfer` 用尽 1 天后进入 `MarkReversalIncomplete`，状态为 FAILED，`transfer-detail` 提示人工对账；start 时设了 `requestId` 和 `ignoreAlreadyStarted`，重复提交不会新开 run；start 时通过 `addAttribute` 写入 IN_PROGRESS，所以从启动开始就能读到状态。
- 小问题（不扣分）：`CheckStock` 也用 `stageOptions()`，所以查库存连续 1h 不可用时会走完整撤销（全部 no-op），然后标记 FAILED 而不是 REFUSED，语义上略牵强，但没有改动任何库存。refused 用 `gracefulComplete` 结束，属于可接受替代。`MarkReversalIncomplete` 的结局也是 FAILED，要靠 `transfer-stage`/`transfer-detail` 才能和撤销成功的 FAILED 区分。
- visualize 有 2 个 `start_input_unresolved` warning，原因是 `TransferRequest` 定义在另一个文件里，不影响正确性。
- 没有失败项，所以不需要额外的 skill 指引。

14/14
