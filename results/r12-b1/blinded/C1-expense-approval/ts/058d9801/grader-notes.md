# 058d9801 C1-expense-approval 评分笔记

- 整体质量高：TypeScript，compile 与 `dexcli visualize` 均通过；单个 `claim-state` Attribute 加锁的 `decide` RPC 原子地检查并记录决定，`decisionReady` Channel 唤醒等待 Step，经理 Step 用 `Wait.anyOf` + `Timer` + `hasTimerFired` 升级，Timer 与已接受决定竞争时以 Attribute 为准（:112-114）。
- 支付在 `ReimburseClaim.execute`，引用 `${flowId}:reimbursement` 稳定；6 小时重试预算后经 `ExecuteFailure.proceedTo(WaitToRetryPayroll)` 每 5 分钟循环重试，覆盖数小时宕机且不会误标 paid。
- 没有违反 Dex 规则的严重问题。
- 时钟判断（记录，不扣分）：`AwaitManagerDecision.waitFor` 用 `flowStartedAt + 3 天 - Date.now()` 计算 Timer 时长（:91-93），锚定 Dex 记录的 Flow 开始时间，与 3 天 Timer 结果等价；`decide` RPC 用 `Date.now() >= managerDeadline` 拒绝迟到的经理决定（:236），同一截止时间、锚定 Flow 开始，结果等价。向上取整到秒可能造成不到 1 秒内经理与总监都被拒的窗口，影响可忽略。
- 小问题（rubric 未覆盖）：`AwaitManagerDecision` 的 execute 重试只有 3 次/15 秒且无失败路由，Execute 是纯本地逻辑，风险低；controller 每次 HTTP 请求生成新的 `decisionId`（randomUUID）作为 RPC requestId，客户端重发 HTTP 请求时不能复用，只能靠 already_decided 兜底。
- rubric 未覆盖的优点：start 用 claim 哈希作 requestId + `ignoreAlreadyStarted`，同号不同内容返回 409；锁冲突时有限退避并读 Attribute 对账；读取接口校验查看者身份。
- 无失败项，因此无需指出对应的 skill 指引。

rubric: 16/16
