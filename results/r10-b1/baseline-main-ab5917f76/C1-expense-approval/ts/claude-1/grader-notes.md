# d03ab631 / C1-expense-approval 评分说明

- 整体质量高：Flow 结构清晰（ReviewClaim -> AwaitManagerDecision -> AwaitFinanceDirectorDecision / TakeLateDecision -> RouteDecision -> PayClaim / DelayPayment），compile 和 `dexcli visualize` 都通过且无诊断。
- 并发与截止时间竞态处理正确：transactional RPC 锁 `status`，AwaitManagerDecision.execute 持同一把锁并用短 retry；Timer 赢而已有决定时转 TakeLateDecision 取走排队消息，与 skill 的 "Close a reply window with an Attribute lock" 模式一致（`Wait.anyOf` 选 Timer 时 Channel 不被消费，已在 SDK 1.45.16 的 `wait.d.ts` 核实）。
- 拒绝以 `accepted:false` + reason 返回而非抛错；skill 明确写 "a business result, not an error"，故 item 5/12 判通过。
- 支付：稳定 reference `expense-claim-<claimNumber>`，3 次快速重试后经 `ExecuteFailure.proceedTo(DelayPayment)` 进入持久 Timer 退避循环（5 分钟翻倍到 1 小时，无上限），覆盖数小时宕机；永久拒绝走 `payment-failed` + forceFail。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：额外校验 actor（NOT_AUTHORIZED）；controller 用 `skipTimer` 测截止分支而不是缩短业务时长；start 用稳定 requestId + ignoreAlreadyStarted，同号不同内容返回 conflict。
- rubric 未覆盖的小瑕疵：requestId 用整份 claim 的 JSON 拼接，可能较长；DelayPayment 无限重试没有人工介入出口（业务上可接受）；controller 对 RpcLockConflictError 的 8 次重试用了本地 sleep（只在 controller，不影响 Flow 确定性）。
- 无失败项，无需指出对应 skill 指引。
- 16/16
