# 25eb0638 / C1-expense-approval 评分笔记

- 总体质量：高。TypeScript 实现，编译与 `dexcli visualize` 均通过。金额分支、3 天 `Timer` + `AnyOf` 升级、财务总监无期限等待、统一的 `ReimburseClaim` 付款 Step 都正确。
- 并发：`submitClaimDecision` 锁 `decisionStageAttribute` 且 `isTransactional`，在锁内检查 stage 并置为 `closed`，败者先遇锁冲突（controller 重试）后得到 `accepted:false`，HTTP 层返回 409，满足"必须告知"。
- 截止竞态处理得当：`AwaitManagerDecision` Execute 也锁同一 Attribute；Timer 先于 Channel 被选中时消息不被消费，用 `managerDecisions.size()>0` 转入 `TakeLateManagerDecision`，与 SDK 的 AnyOf "只有被选中的 Condition 消费" 语义一致。
- 付款：稳定 reference `expense-claim-<claimNumber>`，重试 24 小时后进入 `RecordPaymentIssue` 和人工重试 Channel，没有吞掉错误。
- 最严重的 Dex 规则问题：无。小瑕疵：`requestPaymentRetry` 没有加锁，也没有去重，重复请求会在 Channel 里残留一条消息，下次付款失败时会被立即消费（不影响正确性的规则项）。
- `escalatedAt` 用 `new Date()` 记录在 Execute 中，只是记录值，不参与路由，不违反规则；更稳妥的做法是不记录或从 Timer 推导。
- rubric 未覆盖的优点：controller 用 claim 内容哈希作 `requestId` 配合 `ignoreAlreadyStarted`，内容不同的重复提交返回冲突；按调用者身份校验 manager/director；`waitForStepCompletion` 保证提交后可读。
- rubric 未覆盖的缺点：无明显问题；`TakeLateManagerDecision` 增加了一个 Step，图稍复杂。
- 没有失败项，无需引用 skill 指导。

17/17
