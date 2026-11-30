# a8323808 / C2-stock-transfer 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过（0 warning）。检查库存、四个阶段、失败恢复都拆成了各自的 Step，每个都配了 `executeRetry` 和 `onExecuteFailureProceedTo`。补偿从失败的那个阶段开始，倒序撤销。
- 幂等 reference 用 `flowId/OP` 和 `flowId/OP/undo`，跨重试稳定，每个操作各不相同。undo 接口约定为“原操作未生效时是 no-op，并作废原 reference，防止迟到的 apply”，设计周到。
- 状态 Attribute `transfer-state` 区分四种状态：IN_PROGRESS、COMPLETED、REFUSED、FAILED。start 时用 `addAttribute` 写入初值，另外记录了 rollback 子状态（RESTORED/UNCONFIRMED），staff 能看到补偿是否成功。
- 最严重的 Dex 规则问题（第 13 项失败）：`requireTimeRemaining`（`StockTransfer.java:84-89`）比较 Worker 的 `Instant.now()` 和 `getFirstAttemptAt()+budget`，以此决定是否调用仓库。
  - 这是用存储的时间戳和时钟重新推算剩余预算，而 server 端的 `totalDuration` 已经管了这件事，属于重复判断。
  - 一次调度在 1 小时以内、但派发晚了的重试，或者 Worker 时钟偏差，都可能让本来能完成的转移变成补偿加 FAILED。
  - 没有重复或丢失的副作用，严重程度低。
- 能避免它的 skill 指引：`references/core/patterns.md:370` 的“Never compute the remaining time from a stored timestamp and the clock”，以及 SKILL.md 的 deadline 规则。预算交给 `RetryPolicy.totalDuration`，结果交给 failure route 决定，Step 代码里不必再看时钟。
- rubric 没覆盖、做得好的地方：库存检查耗尽重试时有单独的 `RecordCheckFailure`；补偿本身耗尽重试时，`RecordReversalFailure` 把状态记为 FAILED+UNCONFIRMED，不会让状态一直停在 IN_PROGRESS；start 用了 `requestId`（基于输入的 hash）加 `ignoreAlreadyStarted`，重复的 start 安全。
- rubric 没覆盖的小瑕疵：恢复 Step 的输入类型声明为 `Void`，而失败 Step 的输入是 `TransferRequest` 或 `Mutation`。SDK 会把任意 JSON 解码成 null（`ValueMapper.java:229`），所以运行没问题，但这不符合 skill 里“recovery Step 接收原输入”的约定。补偿循环里每一步都再做一次时钟检查，同样属于第 13 项的问题。

13/14
