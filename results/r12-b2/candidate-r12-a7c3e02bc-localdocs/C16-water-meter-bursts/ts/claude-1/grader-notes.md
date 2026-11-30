# f79362ab / C16-water-meter-bursts 评分说明

- 总体质量高：每个 meter 一个 `MeterFlow`（Flow ID = meterId），单一 Channel `readings` 只由 `ReceiveReading` 消费，start input 先处理，之后按 publish 顺序处理；`FinishReading` 用 `forceCompleteIfChannelsEmpty` 加回到 `ReceiveReading(null)` 的 fallback 原子地关闭 run。
- controller 采用 start-first（`ALLOW_IF_NOT_RUNNING` + 按 reading 派生的 `requestId` + `ignoreAlreadyStarted`），`FlowAlreadyStartedError` 时 publish，`FlowNotActiveOrNotFoundError`/`FlowClosingError` 时重新 start。rubric 写的是 publish-first，但 start-first 正是 skill 中 TypeScript drain pattern 的写法，保证相同（不丢、不重复副作用、resend 返回已接受），按规则 2 判通过。
- 没有发现严重的 Dex 规则违反。
- rubric 没覆盖的问题：`AddConsumption`/`CheckLeak` 用 `ExecuteFailure.proceedTo(RecordFailure)`，重试预算（5 次 / 5 分钟）用完后跳过该 reading，只计 `failed-count`，consumption 可能没记录，和"Every reading must be added"有出入；这是有意的 poison-message 取舍，但应向业务方说明或改成告警/人工处理。
- rubric 没覆盖的问题：controller 把 start 的非 AlreadyStarted 错误（包括非传输类错误）都当成未知结果立即重试，没有 backoff，最终返回 "unconfirmed" 交给 gateway 重发；可接受，但 closing 窗口可能很快用完 5 次。
- 好的地方：publish 也带 per-reading `requestId`；`ReceiveReading` 额外跳过刚处理过的 sequence；consumption reference 是 meterId:sequence；进度通过 `client.getAttributes` 读取，另有只读 RPC `getProgress`。
- visualize 有 warning `start_input_unresolved`（`Reading` 类型来自另一个文件），不影响正确性。
- 如果遵循 skill 中 error-handling 关于执行失败处理的指导（失败要显式记录并让人处理，不能悄悄丢业务效果），可以避免 RecordFailure 跳过 consumption 的隐患。

rubric_passed/rubric_total: 8/8
