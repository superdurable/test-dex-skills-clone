# ab658d1f 评分笔记

- 整体：简洁正确。Deferred choice 用写死的 3 天 Timer；RPC 加锁并原子记录决定；角色和人员都会校验；visualize 无诊断。
- 最严重的 Dex 规则问题：rubric 内没有。值得注意的是 `ReimburseClaim.execute` 用 `asyncio.sleep(20)` 加心跳在 Execute 里循环重试 payroll (expense.py:108-116)，没有交给 RetryPolicy 的退避。它不是业务时间，心跳间隔符合 Polling 模式的界限，所以 item 8 判通过。但它会长时间占用 Worker 槽位，最长 7 天的 method timeout 也偏大。
- rubric 未覆盖：`asyncio.wait_for(asyncio.to_thread(...), 10)` 超时后线程仍在后台跑，可能与下一次调用并发，正确性只靠 payroll 按 reference 去重；只捕获 TimeoutError/ConnectionError/OSError，其他错误交给无限次重试。
- 对应 skill 指引：python.md 的 "asyncio.sleep in execute is not a durable Timer"，以及 Polling 模式 "retry policy covers ... transient errors"。可以改用有退避和 total_duration 的 RetryPolicy。

rubric: 16/16
