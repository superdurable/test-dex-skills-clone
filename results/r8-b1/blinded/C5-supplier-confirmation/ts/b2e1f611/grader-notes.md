# b2e1f611 / C5-supplier-confirmation 评分备注

- 整体质量高：一个 `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, buyerCancels, Timer 48h)` 竞争，locked Execute 关闭 `answer-window`，Timer 赢后用 size 检查转到 `TakeAnswerAdmittedBeforeDeadline`，基本照搬 skills 的 Decision with Deadline 骨架；controller 的 start、RPC、关闭后报告、`waitForFlow` 和 Attribute 读取都正确；compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`execute`（src/purchase-order-flow.ts:78-107）从不调用 `context.hasTimerFired()`，把"三个 Channel 都没有结果"当成超时（105-107）。按 AnyOf 语义用排除法结果碰巧正确，但违反 skills "Never treat 'no Channel result' as 'the deadline passed'"，rubric 第 2 项明确要求先检查 `HasTimerFired`，判 fail。
- rubric 没覆盖的问题：answer RPC（206-212）只检查窗口，不在第一个回复时关闭窗口，所以 Execute 运行前第二个回复（如 confirm 之后的 decline）也会得到 "received"，但它永远不会决定结果。skills 的 reply-window 规则要求"the first reply closes the window"并"Close the window in the reply RPC and in the Execute on every branch"。第 4 项仍靠定义 (b)（声明顺序）通过。
- rubric 没覆盖的问题：locked Execute 的 retry 只给了 `maximumAttempts: 5`，没有 total duration 和单次 timeout；skills 要求三项都显式给出短预算。
- 做得好的地方（rubric 未计分）：fulfilment 用 `ExecuteFailure.proceedTo(RecordHandOffFailure)`，失败时结果仍是 confirmed；用 `skipTimer` 测超时而不改业务时长；README 写明了 "same moment" 用的哪个定义。
- 能避免失败的 skill 指引：typescript/primitives.md 的 Wait and Timer 示例（先 `if (context.hasTimerFired())`），以及 core/patterns.md Decision with Deadline 的 "In Execute, check which Condition fired"。

rubric_passed/rubric_total: 12/13
