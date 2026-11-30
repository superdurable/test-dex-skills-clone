# c9d70314 grader notes (Python)

- 整体质量高：轮询有单次超时与心跳，每次变化随决策提交 Attribute 并写 Stream，3 天 watchdog 从提交开始，跨轮询重入有效；14 天 handler 有 case number 才撤回，并有失败路由。
- 最严重的问题：watchdog 与记录结果的轮询 Step 都没有声明共享 Attribute 锁。Timer 触发时，watchdog 不加锁读取 `CHECK_STATUS`；轮询正在提交 approved 时，可能先给员工发出 "check overdue" 通知（README 自己承认 "a small race exists"）。互相 `with_canceling_steps` 能避免状态冲突，但避免不了错误通知。
- rubric 未覆盖：轮询失败路由 `RecordCheckLookupFailed` 只通知、不改状态（由 watchdog 收口，合理）；`RecordExpiryWithoutWithdrawal` 被 analyzer 报 unreachable，这是 handler 失败路由的已知可视化限制。
- 失败项原因：
  - item 4: `agent-slip` — core/patterns.md:319 "The watchdog and the Step that records the result declare the same Attribute lock. When the Timer fires, the watchdog reads the status under that lock..."

rubric: 10/11
