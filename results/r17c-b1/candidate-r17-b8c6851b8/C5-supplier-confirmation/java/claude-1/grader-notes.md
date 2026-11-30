# bcbf06f0 / C5-supplier-confirmation 评分说明

- 整体质量：好。单个 `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, cancellations, Timer 48h)`，确认按声明顺序和 Execute 检查顺序优先（rubric item 4 定义 (b)），Timer 通过三个 `forOne` 都未消费消息来推断，符合 2026-11-29 修订后的 item 2。
- 结果同时写入 `status` Attribute 和 completion output；controller 用 `getAttributes` 读状态，RPC 用 `newRpcStub` + `invokeRPC`，已关闭的 run 返回 `IGNORED_FINAL_*`，不崩溃。
- 履约调用 `HandOverToFulfilment` 只在 confirmed 分支的 Execute 中，传 purchase order number（服务的 key field），有 retry policy（totalDuration 1h）和 `onExecuteFailureProceedTo(RecordHandOverFailure)` 失败路由。services-log 显示 1 次 applied，无重复。
- 最严重的 Dex 规则问题：无实质违规。小问题：`HandOverToFulfilment.execute` 捕获 `InterruptedException` 后返回 `StepDecision.deadEnd()`（PurchaseOrderFlow.java:122-124）。Dex 取消 handler 时会中断线程，此时提交的决定大概率被丢弃；但若被接受，分支会以 `fulfilmentState=PENDING` 结束且 Flow 无活动 Step 仍运行，履约丢失。更稳妥是重新抛出让 attempt 失败重试。
- 另一处可改进：RPC 检查 `status` 拒绝迟到答复只是体验优化，不加锁，不影响正确性（迟到消息不会被消费）。README 正确说明了"在决定提交前接受的答复可能输给已触发的 Timer"。
- visualize 有 2 个 `start_input_unresolved` warning（输入类型在单独文件），不影响评分。
- rubric 未覆盖：handler 内中断处理方式；Flow 构造函数注入 `FulfilmentClient` 符合 constructor injection 规则（好）。
- 若遵循 skill 中 "A delivered attempt interrupted ... fails and uses a retry" 的指导，让中断以异常结束 attempt，可避免上述 deadEnd 隐患。

13/13
