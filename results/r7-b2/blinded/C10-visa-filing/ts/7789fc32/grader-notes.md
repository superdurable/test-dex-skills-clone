# 7789fc32 / C10-visa-filing 评分笔记

- 总体：代码紧凑，结构正确。用的是 WaitFor Timer 轮询（PollCheck -> RecordCheck -> PollCheck），另有一个并行的 3 天 Timer watchdog（CheckDeadline，和 RecordCheck 共用 `outcome.lock()`）、`ExecuteFailure` 恢复路由、14 天 Flow timeout handler，以及只在状态变化时写的 Stream 加 check-status Attribute。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：没有违反硬性规则。最接近的一条是轮询循环没有带 round number，也没有最大轮数，只靠 14 天 Flow timeout 结束循环。skill（patterns.md 的 Polling with WaitFor Timer 一节）要求“Carry a round number in the input and stop at a maximum”。它的 Never 列表写的是“maximum round count or deadline”，因此我按有 deadline 判 item 2 通过；更严格的读法会判失败。
- rubric 没覆盖到的问题（扣分方向）：
  - 记录 `check overdue` 后轮询继续。之后如果状态变成 approved 或 refused，RecordCheck 会把 outcome 覆盖成 `awaiting pickup` 或 `refused`。业务上 `check overdue` 不是终态，这一点 README 也没说明会被覆盖。
  - PollCheck 没有配 execute failure route。按默认重试（4 小时），portal 一直不可用时 Flow 会直接失败，没有业务状态。skill 写明 “Route exhausted retries with the execute failure route”。
  - choosePickup RPC 没有加锁，也没有改状态，重复调用会往 Channel 发两条消息（影响小）。
  - 轮询间隔 15 分钟，“as it happens” 的实时性偏弱，但这一项不计分。
- rubric 没覆盖到的优点：
  - 撤回统一用 reference（flowId）加幂等 key，提交结果不确定时也能撤回。
  - 外部调用都有短 timeout 和稳定的幂等 key。
  - Stream 写入和 Attribute 更新在同一个短 Step 里一起提交，watcher 读到的状态和 Attribute 一致。
- 能避免上述问题的 skill 指引：
  - patterns.md 的 Polling with WaitFor Timer 一节（“Bound the loop. Carry a round number”“Route exhausted retries with the execute failure route”）。
  - timer.md 的 Self-check（“stop at a maximum round count or deadline”）。
- rubric_passed/rubric_total: 11/11
