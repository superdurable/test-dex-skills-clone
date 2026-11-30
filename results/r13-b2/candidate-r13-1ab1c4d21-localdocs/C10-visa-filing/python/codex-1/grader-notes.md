# c84ddae1 / C10-visa-filing 评分说明

- 整体质量较高：采用 WaitFor Timer 轮询形态（`PollSecurityCheck` 的 WaitFor 只等 Timer，Execute 做一次 async httpx 查询），`go_to_many` 同时启动 `CheckDeadline` 3 天 watchdog，14 天 Flow timeout + handler 依次撤回 case、通知旅客；提交、撤回、通知都有失败路由，调用的是提供的服务，没有自写替身。services log 中没有业务 key 被重复 apply。
- 最严重的 Dex 规则问题：`PollSecurityCheck`（`visa_flow.py:178`）和 `SubmitApplication`（`visa_flow.py:130`）的 Execute 持有 `application-state` lock，同一把 lock 也被 RPC `choose_pickup` 获取，却在持锁期间调用 portal（`get_check`、`submit`）。轮询每 10 秒一次，每次都会让 pickup RPC 遇到 lock 冲突；controller 用 `RpcLockConflictError` 重试来掩盖（`visa_controller.py:62-70`）。`dexcli visualize` 已经报出两条 `locked_method_external_call` warning，agent 没有处理。
- 3 天截止：截止时间是在提交 Execute 里用 Worker 时钟算出来的，存进 Attribute 后由 WaitFor 换算成 Timer。它是持久的绝对时间，和 lock 配合不会和已提交的结果冲突，所以判为等价的 durable deadline。它不是控制器 input 携带的 Worker 时钟。
- rubric 没覆盖、但值得注意：记录 `check overdue` 后轮询还会继续，之后的审批结果会覆盖 status（`check_overdue` 标志保留），这是合理的业务选择；截止后才看到最终结果时也算 overdue（`visa_flow.py:189-191`），这一点更严格，也说得通。`state-revision` 作为 Attribute match 的 revision 是 skills 推荐的做法。
- `notify_staff` 和 `notify_traveler` 没有幂等 key（服务也不支持），重复执行可能重复通知，参考答案也接受这一点；README 已说明。
- 能避免失败的 skill 指引：skills 的 lock 规则要求“RPC 也会获取的 lock 不能在 Execute 里跨外部调用持有”，状态变化应交给一个持锁的短 Step 提交（参考答案的 `RecordCheckStatus` 做法），或者让轮询 Step 不加锁。另外应把 `dexcli visualize` 的 `locked_method_external_call` warning 当作必须修的问题。

rubric_passed/rubric_total: 10/11
