# 2a24596b / C1-expense-approval 评分笔记

- 整体质量高：TypeScript 实现，一个 `ExpenseClaimFlow`，状态集中在 `claimState` Attribute；决策 RPC 用 `lockAttributes` + `isTransactional` 原子地检查并记录决定，再 publish `decisionRecorded` 唤醒等待 Step；`AwaitManager` 用 `Wait.anyOf` 让 Channel 和 Timer 竞争，并检查 `hasTimerFired`；支付在无锁的 `ReimburseClaim` 的 Execute 里，参考号为 `payroll:${flowId}`，4 小时重试预算加 `ExecuteFailure.proceedTo(RetryPayroll)` 无限循环。
- 没有发现违反 Dex 规则的问题。
- 需要记录的时钟用法（不扣分）：`AwaitManager.waitFor` 用 `flowStartedAt + 3d - Date.now()` 算 Timer 剩余时长，锚定 Dex 记录的 Flow 开始时间，结果等价；Worker 本地时钟偏差可能让截止时间偏移几秒。RPC 里用 `Date.now() >= managerDeadline` 拒绝过期的经理决定，属于 skill "Fine" 列表中的"与已存截止时间比较以校验请求"。
- 3 天从 Flow 开始计算而不是从进入经理审批计算；`RouteClaim` 紧接启动执行，业务上等价。
- 启动按 skill "Start first"：稳定 Flow ID + 由完整请求算出的 Request ID + `DISALLOW` + `ignoreAlreadyStarted`，已启动错误映射为 409，处理得当。
- 控制器对 `RpcLockConflictError` 做有限重试，Flow 关闭后用 `getAttributes` 判断 already_decided，拒绝都以 409/403 告知调用者。
- rubric 未覆盖的优点：决策带 `decisionId`，相同决定重放幂等返回 accepted；`ReimburseClaim` 设置 `heartbeatTimeoutMs` 与方法超时匹配，并传入 `cancellationSignal`，符合 skill "Silent calls need a higher heartbeat timeout"；锁住 `claimState` 的 Step 都不做外部调用，符合 "No external call under a lock that an RPC takes"。
- rubric 未覆盖的小问题：金额用整数美分（`amountCents`），与提示中"美元金额"表示不同但等价；`RouteClaim` 与 `AwaitManager` 的 Execute 重试只有 15 秒且没有失败路由，属于纯本地逻辑，影响很小。
- 无失败项，因此无需引用 skill 指导来避免失败。

17/17
