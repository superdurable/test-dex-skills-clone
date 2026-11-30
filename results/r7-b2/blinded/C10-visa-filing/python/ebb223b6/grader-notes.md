# C10-visa-filing / ebb223b6 评分说明

- 总体质量：较好。Python 解答结构清晰：提交用稳定 reference + 5 次重试 + `ExecuteFailure` 恢复 Step；WaitFor Timer 形态轮询；独立的 3 天 watchdog Step 用 canceling steps 与结果互斥；14 天用 Flow timeout + handler；Stream 只在状态变化时写，Attribute 是记录。compile 和 visualize 均通过。
- 最严重的 Dex 规则问题：`PollSecurityCheck` 的 `lookup_check_status`（visa/flow.py:185）没有自身调用超时，只依赖 60 s Execute method timeout，违反 skill Polling「Never: Call an external system without its own timeout」，第 2 项因此判 fail。
- 同一 Step 的 `execute_retry=RetryPolicy(maximum_attempts=10)`（flow.py:176）没有 execute failure route：门户短时故障耗尽重试后整个 Flow 失败，没有业务状态，也不通知 staff。rubric 没覆盖这一点，但违反 skill「Route exhausted retries with the execute failure route」。
- 轮询没有轮数上限（`POLL_COUNT` 只计数，不在 input 里，也不判断最大值）。不过 3 天 watchdog 和 14 天 Flow timeout 限制了循环，符合「Loop without a maximum round count or deadline」中的 deadline 分支。
- 第 4 项细节：watchdog 不在锁内检查状态，竞态时 Dex 在 commit 时决定取消集合，所以 `check overdue` 的记录不会被提交，但 `notify_staff` 这个外部效果可能已经发出（参考答案用共享锁避免）。rubric 只要求不记录，所以判 pass。
- rubric 漏掉的优点：14 天 handler 按我方 reference 撤回，可以覆盖提交仍在进行、尚未记录 case number 的情况；start options 有完整的 request ID 和 `IdReusePolicy.DISALLOW`；controller 的 Stream 读取按 revision 去重。
- 能避免失败的 skill 指导：patterns.md「Polling with WaitFor Timer」伪代码里的 `provider.getStatus(..., timeout = short)`、「Bound the loop. Carry a round number in the input and stop at a maximum」，以及「CheckJobStatus options: execute failure route」。
- 10/11
