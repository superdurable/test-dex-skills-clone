# C2-stock-transfer / c4d9cba6 评分笔记

- 整体质量高：编译和 `dexcli visualize` 都通过（只有 2 个 `start_input_unresolved` 警告，因为 `TransferRequest` 在另一个文件里声明）。check 加四个 stage 各自是一个 Step，每个 stage 重试 1 小时，用 `onExecuteFailureProceedTo` 经 `FailAfter*` 路由到 `ReverseCompletedStages`，reversal 重试 1 天，失败后由 `AbandonReversal` 执行 `forceFail`。
- 幂等 reference 是 `transferId-<stage>` 和 `-reverse`，稳定，而且每个操作不同；undo 带上原 reference，没执行过的 stage 上是 no-op，失败的那个 stage 也一并撤销（覆盖了"超时后其实已经执行"的情况）。
- 没有发现违反 Dex 规则的问题。
- rubric 没覆盖到的小问题：一个 stage 放弃后，在 reversal 完成之前 `transfer-status` 就已经是 FAILED（`markFailedAndReverse`，TransferFlow.java:192），staff 只能从 `transfer-detail` 分辨 reversal 是否还在进行。这个做法在 README 里写明了，可以接受。
- rubric 没覆盖到的小问题：controller 的 `requestId` 用了 `record.hashCode()`（TransferController.java:32），哈希值取决于 JDK 实现，而且有碰撞可能。同时又开了 `ignoreAlreadyStarted(true)`，所以"同一个 ID、内容不同就返回 409"这个说法能不能成立，取决于 SDK 的语义。不计分。
- rubric 没覆盖到的小问题：stage Step 设了 60s 的 `heartbeatTimeout`，但没有 heartbeat，等于又加了一个和 method timeout 一样的上限，没有坏处。
- 做得好的地方：起始时就写入 IN_PROGRESS；check 本身失败也有路由；reversal 每撤销一个 stage 就记录一次 heartbeat。
- 没有失败项，不需要对应 skill 指引。

14/14
