# 1597c2c8 / C1-expense-approval 评分笔记

- 整体质量高：单个 `claim-state` Attribute + `decisions` Channel，事务性 RPC `decide_claim` 持锁校验 status 与角色后写入并 publish；`AwaitManager` 用 `Wait.any_of(for_one, Timer 3 days)`，Execute 持同一把锁，Timer 触发时若已有排队决定则走 `TakeQueuedDecision`，竞态处理比参考答案更显式。
- 编译与 `dexcli visualize` 都通过；visualize 有 1 条 `lock_requirement_not_declared` 警告（`ReimburseClaim` 写 `claim-state` 不持锁）。此时 RPC 只读不写，实际不会丢更新，算小问题。
- 最需要注意的 Dex 规则问题（不严重）：支付重试主要靠 `ReimburseClaim.execute` 里自写的无限 `while True` + `asyncio.sleep(30)` 心跳循环，而不是 Dex `execute_retry`；`asyncio.wait_for(asyncio.to_thread(...), 10)` 超时后线程仍在运行，可能堆积线程（因为 reference 稳定，不会重复付款）。
- 第 5 项：输掉的一方收到的是正常 RPC 结果 `"not accepted"`，不是 error。业务上已"告知"，检查与记录是原子的，按等价机制判 pass；但只看异常的调用方可能漏掉这个结果。
- rubric 没覆盖的点（好）：decision_id 幂等重放（同 ID 同内容返回 accepted），start 用 `request_id` + `ignore_already_started` 让重复提交幂等，金额用整数美分。
- rubric 没覆盖的点（差）：`AwaitManager`/`AssessClaim` 的 `execute_retry` 只给 5 次 / 30 秒，持久的临时故障会让 Flow 失败；Claim 输入额外加了 `finance_director` 字段（prompt 没有要求，可以接受）；`show` 只靠 CLI 传入的 actor 做"授权"，README 已说明。
- 对应 skill 指引：SKILL.md "Long-running Steps set their time budget" 以及 core/step.md 的 retry/time-bounds 规则，建议外部调用失败交给 Dex retry policy 并显式设置 total duration，Execute 内的循环只用于轮询；按 visualize 警告声明锁或说明理由。
- 16/16
