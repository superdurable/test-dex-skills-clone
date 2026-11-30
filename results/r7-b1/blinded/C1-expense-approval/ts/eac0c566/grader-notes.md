# eac0c566 / C1-expense-approval 评分说明

- 总体质量很高：TypeScript 解答结构清晰，`ExpenseClaimFlow` 共 5 个 Step，compile 和 `dexcli visualize` 都通过（0 个 warning）。
- 并发和升级的处理是本解答的亮点：`decideClaim` RPC 和 `AwaitManagerDecision.execute` 共用 `claim-status` lock（`executeLockAttributes`），所以 3 天升级和经理的决定以原子方式互斥，只会有一个决定生效。
- 没有发现严重的 Dex 规则违反。WaitFor 只构造 Condition；支付放在 Step Execute 里，reference 是 `expense-claim-<claimNumber>`，不随重试变化；RPC 只做校验、写 Attribute 和 publish。
- 有一点可以商榷：输掉并发的一方收到的是 `accepted:false` 加原因，不是 error。controller 会把它返回给调用方，满足“必须告知”，所以判 pass。
- 有一处容易误会的写法：channel 只用来唤醒，真正的决定由 RPC 写进 `finalDecision`。这是合法设计，不算问题。
- rubric 没覆盖、但做得好的地方：重复提交时，用 input 哈希作为 `requestId`，配合 `ignoreAlreadyStarted` 和 `DISALLOW`，详情不同时报 conflict；支付重试 12 小时后进入 1 小时暂停循环，永远不会放弃，也不会标错 PAID；RPC 还校验 `managerId` 是否为该员工的经理；状态在 Flow 关闭后仍可读。
- rubric 没覆盖、但值得注意的地方：
  - 状态存了 `APPROVED`，但金额 ≤500 的自动批准路径马上进入支付，`APPROVED` 只是一个短暂的中间状态，这个可以接受。
  - controller 遇到 `RpcLockConflictError` 时最多重试 5 次，用的是 `setTimeout` 退避。这段代码在 controller 里，不在 Flow 里，不违反规则。
- 没有失败项，所以不需要额外引用 skill 指导。
- rubric_passed/rubric_total: 16/16
