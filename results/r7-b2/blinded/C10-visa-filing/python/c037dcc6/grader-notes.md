# C10-visa-filing / c037dcc6 评分笔记

- 总体质量：设计紧凑且基本正确。提交用 application_number 做幂等 reference，5 次重试后经 ExecuteFailure 路由到 SubmissionFailed；轮询用 WaitFor Timer 形状，3 天用并行的 CheckDeadline durable Timer，与轮询 Step 共用 STATUS 锁、终态时在同一提交中取消 watchdog；14 天用 Flow timeout + handler。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题：外部调用没有自己的超时。lookup_portal / submit_portal / withdraw_portal 都无 timeout 参数，PollSecurityCheck 也没有设 execute_method_timeout 和 retry/failure 路由（invalid status 抛 ValueError 只能靠默认重试）。这是第 2 项失败的原因。
- 次要问题：SubmitApplication、PollSecurityCheck 在持有 STATUS 锁时做外部 I/O（README 自己承认替换真实服务前需拆成 effect + 短 commit Step）；skills 要求"Do not hold Execute locks for the whole wait. Commit locked results in a short following Step"，本方案只锁单次 Execute，rubric 第 10 项不扣分。
- visualize 有 lock_requirement_not_declared 警告（STATUS 未声明 writes_require_lock），baseline skills 中没有对应规则，不扣分。
- 轮询循环没有 round number 与上限，但 3 天 watchdog 取消轮询、14 天 Flow timeout 兜底，按 skills "maximum round count or deadline" 视为已有界；rubric 对 Timer 形状只写了 round 上限，未覆盖"deadline 代替轮数"这种等价设计。
- handle_timeout 在 case number 未提交时仍按 reference 撤回，覆盖了"已被 portal 接受但未记录 case"的情况，优于参考答案的跳过做法；rubric 未区分。
- CheckDeadline 的 Execute 不重读状态，依赖终态决策的 with_canceling_steps 与共享锁保证不误报，正确但比参考答案的"锁内检查仍未结束"更脆弱；rubric 未考察。
- RPC choose_pickup 写入 AwaitPickup 加锁的 STATUS，偏离 skills "RPC 只校验并发布到 Channel"，但此处起到一次性窗口的作用，rubric 未考察。
- 若遵循 dex-app-builder SKILL.md "Give every external call its own timeout, shorter than the Step's method timeout" 以及 core/patterns.md Polling with WaitFor Timer 伪代码中的 provider.getStatus(..., timeout = short)，第 2 项即可通过。

rubric_passed/rubric_total: 10/11
