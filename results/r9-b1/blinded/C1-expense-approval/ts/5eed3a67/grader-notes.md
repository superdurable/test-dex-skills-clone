# 5eed3a67 / C1-expense-approval 评分笔记

- 整体质量较高：编译和 `dexcli visualize` 都通过；transactional RPC `recordDecision` 锁住 `claimProgress`，同时检查角色、阶段和已有决定，并发时只有一个决定生效，输者得到 `decision_already_recorded` 或 lock conflict；付款在 `ReimburseClaim.execute` 中，reference 由 claim number 派生，24h 重试之后经 `RetryPayroll` 无限循环，能撑过几小时的停机。
- 最严重的 Dex 规则问题：`AwaitManagerDecision.waitFor`（src/expense-claim-flow.ts:159）用 `flowStartedAt + 3d - Date.now()` 计算 Timer 剩余时间，违反 skill 的 "Never re-derive the remaining time from a stored timestamp"；Worker 晚进入该 Step 时 Timer 会变短，且 WaitFor 结果依赖墙钟。应直接用 `Timer.byDuration(MANAGER_DEADLINE_MS)`。
- 状态可见性问题：`claimProgress` 从不写入 `pending_manager` 和自动批准的 `approved`，由 controller 用 `initialProgress(claim)` 推导（controller.ts:96）；直接读 Attribute（例如 Dex Web 或其他 Client）看不到"等待经理"。`RouteClaim` 应写入初始状态。
- RPC 里用 `Date.now()` 拒绝超时后的经理决定（line 300），属于 skill 允许的"用时钟校验请求"，不扣分。
- rubric 未覆盖的优点：`isSameDecision` 让同一决定重复提交幂等返回 accepted；controller 对 Flow 已关闭时回退到 Attribute 读取，给出准确原因；`not_authorized` 校验 actorId 与 managerId。
- rubric 未覆盖的瑕疵：决定 RPC 拒绝时返回 `accepted:false` 输出而不是错误，CLI 用退出码 2 表示，可接受；`cents()` 用字符串解析 number，对科学计数法金额会被前面的正则挡住，问题不大。
- 若遵循 SKILL.md "Deadlines that trigger work are durable Timers" 一条（用新的完整 Timer，不从存储时间戳反推剩余时间），可避免第 14 项失败；若遵循 "Terminal reads ... Every result or status a user must see has such a read path: a result Attribute"，由引起变化的 Step 写入每个状态，可避免第 10 项失败。

rubric_passed/rubric_total: 14/16
