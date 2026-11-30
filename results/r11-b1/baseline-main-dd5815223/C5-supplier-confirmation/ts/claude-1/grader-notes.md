# 0831c0d0 / C5-supplier-confirmation 评分笔记

- 整体质量高：一个等待 Step `AwaitSupplierAnswer` 用 `Wait.anyOf` 组合 confirm、decline、buyer-cancel 三个 Channel 和固定 48h Timer；`execute` 先查 `hasTimerFired()`，再按 confirm > decline > cancel 决定，结果只写一次。
- RPC 只 publish，读 `outcome` 只用来对晚到的调用直接返回最终状态，不写任何 Step 会读的数据，符合 item 1。
- confirm 优先按定义 (b) 实现：`AnyOf` 声明顺序和 `execute` 检查顺序都把确认放在拒绝之前。
- 履约调用在 `HandOffToFulfilment.execute`，幂等键 `${flowId}:fulfilment` 稳定；有 retry 预算（`totalDurationMs`）和 `ExecuteFailure.proceedTo(RecordFulfilmentFailure)` 失败路由，超出 rubric 要求。
- 结果同时有完成输出和 `outcome` Attribute；controller 用 `waitForFlow` 再 `getAttributes` 读，晚到 RPC 捕获 `FlowNotActiveOrNotFoundError`/`FlowClosingError` 后返回最终结果。
- 没有发现 Dex 规则违反。没有时钟用法，Timer 时长为常量。
- 小问题（rubric 未覆盖）：`RecordFulfilmentFailure` 的完成输出仍为 `confirmed`，履约失败只体现在 `fulfilment-status` Attribute，调用方只看输出会漏掉失败；业务上可接受但应在 README 说明。
- 小问题：`placePurchaseOrder` 同时用 `ignoreAlreadyStarted: true` 和捕获 `FlowAlreadyStartedError`，依赖 requestId 区分重试与冲突，语义略绕，但不影响评分。
- rubric 未覆盖的优点：集成测试用 `skipTimer` 覆盖 48h 到期路径，以及晚到 confirm/decline/cancel 不改结果。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 13/13
