# cb021dae / C10-visa-filing 评分说明

- 整体质量较高：Java 1.45.2，编译和 `dexcli visualize` 都通过（1 个 warning）。采用 WaitFor Timer 轮询加上独立的 3 天 watchdog Step（`WatchCheckDeadline`，只进入一次，持久 Timer），14 天用 Flow timeout + HANDLER，handler 用 GoTo 转入 `WithdrawExpiredCase` → `NotifyTravelerOfExpiry`。所有调用都打到提供的服务上，没有自写 stand-in；services-summary 没有重复 apply，也没有一个业务键对应多个 reference 的情况。
- 最严重的 Dex 规则违规（item 10）：`PollSecurityCheck` 和 `SubmitApplication` 的 Execute 声明了 `application-state` 锁，`selectPickupSlot` RPC 也取这把锁，而这两个 Execute 在持锁期间调用 portal（`services.check` / `services.submit`）。每一轮轮询都会让 pickup RPC 碰到 lock conflict；Main.java 把它映射成 503 + Retry-After，算是缓解，但规则本身仍然违反。visualize 只报了 Submit 这一处，Poll 那一处漏报了。
- 照 skill 的 `references/core/attribute.md` 中 “decide and commit under the lock in that Step, then make the external call in the next, unlocked Step” 去做就能避免：查询放到无锁的 Step，再由一个短的、持锁的提交 Step 写 Attribute（参考答案的 `RecordCheckStatus` 就是这样）。
- item 4 的边界：dueAt 由 Submit Execute 用 Worker 时钟算出，作为 Step input 持久化，watchdog 的 WaitFor 再用 `System.currentTimeMillis()` 算剩余时长。Timer 本身是持久的，watchdog 只进入一次，所以判通过；直接用 `Timer.byDuration(3 days)` 会更简单。
- rubric 没覆盖的问题：`check overdue` 之后轮询还会继续，之后的 approved 会把状态改成 `awaiting pickup`（业务上说得通，但和参考答案的 ForceFail 不一样）；Steps 和 RPC 里多处用 Worker 时钟 `deadlineReached` 来 deadEnd，属于多余的防御。
- 客户端超时：Java 阻塞 HTTP 设置了 5s request 和 3s connect 超时，满足“建议有 client timeout”。
- 好的地方：状态 Attribute 加 `state-revision`，配合 `waitForAttributeMatch(greaterThan)`，实现简洁；撤回失败有恢复路由（`RecordWithdrawalFailure`），之后仍会通知旅客；timeout handler 遇到终态直接返回。
- 10/11
