# 3c77eaa6 / C2-stock-transfer 评分说明

- 整体质量高：Java 1.45.2 SDK，CheckStock 起始 Step + 四个阶段各自一个 Step，每个阶段 `totalDuration(1h)` 并 `onExecuteFailureProceedTo(BeginReversal)`，ReverseTransfer `totalDuration(1 day)` 并路由到 FailReversal；调用的是提供的 warehouse 服务，没有自己写 fake。
- reference 为 `warehouse-transfer/<transferId>/<stage>` 和 `<original>/reverse`，跨重试和重启稳定、每个操作不同；services-summary 显示没有重复 apply，也没有一个业务键用多个 reference。
- 状态用 `transfer-state` Attribute（in_progress/completed/refused/failed），启动时通过 `addAttribute` 写入初始值；refused 走 gracefulComplete，failed 走 forceFail，可以区分。
- 最严重的 Dex 规则问题（第 13 项失败）：`checkRetryWindow` 用 `Instant.now()` 和 `getFirstAttemptAt()+budget` 比较。在各 Step 的 attempt 开头调用时，截止时间锚定在 Dex 给的时间上，结果等价，只记录不扣分；但 ReverseTransfer 在循环里每个 undo 之前都调用它（TransferFlow.java:265-266），会把正在运行的 attempt 截断，丢掉重试预算本来允许完成的 reversal，按时钟判断规则判不通过。
- 实际影响很小（预算 1 天，一次 attempt 只要几秒），但这个 guard 本身也没有必要：Dex retry policy 的 totalDuration 已经决定什么时候停止重试，代码注释“queued attempts can start later”不是在 Step 里读时钟的理由。
- ReverseTransfer 从记录的当前阶段（包括失败的那一阶段）倒序撤销，正确处理了 timeout_after_apply；单个 undo 失败时继续撤销其余的、最后再抛出，因为 reference 稳定，整批重试是安全的，这是 rubric 没写到的优点。
- 额外的优点：check stock 一直不可用时走 FailStockCheck 并标记 failed；start 用 `requestId` + `ignoreAlreadyStarted`，重试的 start 不会重复。
- rubric 没覆盖的小问题：BeginReversal 只用来改状态，可以合并到 ReverseTransfer；`Reversal` 状态字段是额外的信息，staff 可以读，没有坏处。
- 避免这个失败的 skill 指导：按 skills 里“retry budget = Step retry policy totalDuration + failure route，Step 代码不读时钟”的规则来写，删掉 `checkRetryWindow`，就不会截断 attempt。
- 13/14
