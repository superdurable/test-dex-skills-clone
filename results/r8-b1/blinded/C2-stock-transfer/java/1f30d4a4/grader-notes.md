# 1f30d4a4 / C2-stock-transfer 评分笔记

- 整体质量高：`CheckStock` 先检查库存，四个 stage 各自一个 Step，每个 Step 的 Execute retry 都是 `totalDuration(1h)`，耗尽后经 `onExecuteFailureProceedTo(BeginReversal)` 进入 `ReverseChanges`（`totalDuration(1 day)`），最后 `forceFail`。状态放在一个声明过的 Attribute `transferState` 里，四种状态可区分；controller 用 `startFlow` 加 `getAttributes`，Flow ID 由 transfer ID 派生。
- 幂等 reference 用 `flowId/OPERATION` 和 `.../undo`，跨重试和 Worker 重启都稳定，每个操作各不相同。reversal 从失败的 stage 开始逆序撤销（因为超时时 effect 可能已生效），依赖 `reverse` 对未生效的原操作是 no-op 的契约，这和参考答案的设计一致。
- 没有严重的 Dex 规则违规。唯一有疑问的是 `requireTime` 在 Execute 里读 `Instant.now()`，和 `getFirstAttemptAt()+budget` 比较。它只让超出预算后才派发的 attempt 失败，路由仍由 retry 耗尽决定，属于 skill 允许的「和已存储 deadline 比较」，所以判通过；不过它和 `RetryPolicy.totalDuration` 重复，属于多余代码。
- rubric 没覆盖到的优点：库存检查耗尽也有路由（`RecordFailure`，FAILED 且 reversal=NONE）；reversal 耗尽时记录 `Reversal.INCOMPLETE`，员工能看到撤销没完成；start 用 `requestId` 加 `ignoreAlreadyStarted` 让重复提交安全；还自带运行日志（completed/refused/reversal）作为本地验证。
- rubric 没覆盖到的不足：reversal 一个 Step 里做四次 undo，某个 undo 失败时整个 Step 重试，已完成的 undo 靠 reference 去重，这是正确的但依赖提供方契约；`Warehouse.reverse(change, originalRef, undoRef)` 是比 prompt 更强的接口假设（提供方原子补偿、拦住迟到的原请求），README 也写明了。`.local/optional/` 下留了第二份 Flow 源码，不在构建里，但会混淆 visualize 的输入。
- 没有失败项，不需要指向 skill 指南。

14/14
