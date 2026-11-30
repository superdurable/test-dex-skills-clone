# bcdd7abb / C1-expense-approval 评分说明

- 整体质量高：单个 `ExpenseClaimFlow`，`SubmitClaim` 用 `<= 500` 分流，`AwaitManager` 用 `Wait.any_of(Channel, Timer 3 天)`，`AwaitFinanceDirector` 只等 Channel，所有批准路径汇入 `PayClaim`，拒绝路径直接结束。
- 并发决策：`decide_claim` 是带 `STATUS` 锁的 transactional RPC，先检查 awaiting 状态和角色，再原子地写决策并 publish；`AwaitManager.execute` 也持有同一把锁，所以超时升级和经理决策不会同时生效。
- 第 2 项没有用 `has_timer_fired`，而是在锁内看 `status` 是否仍为 `pending_manager`；结果与参考答案等价，还能更好地处理 Timer 和决策同时到达的情况，按等价机制给分。
- 付款：reference 是 `expense-claim-<claim_number>`，在 Execute 中调用；先重试 12 小时，失败后进入 `PayLater`（1 小时 Timer），再回到 `PayClaim`，可以覆盖服务停机数小时的情况。services-summary 没有重复入账，也没有同一 business key 用了多个 reference。
- 最严重的问题（轻微，不影响评分）：`submit_claim` 在 controller 里用 `time.sleep` 循环轮询 `get_attributes`（controller.py:56-59），没有按 Python error-handling 参考里的建议，在启动后用有上限的 `wait_for_attribute_match`。
- 拒绝决策用返回值 `DecisionResult(accepted=False, reason)` 告知调用方，没有抛异常；这满足「必须告知」，但调用方必须检查 `accepted`。
- rubric 没覆盖的方面：payroll 的 4xx 这类永久错误也会被无限重试（12h + PayLater 循环），而且没有走人工处理的路径；`dexcli visualize` 报了两个 `lock_requirement_not_declared` warning（`status`、`decision`）。人工核对后确认没有真正的并发写：RPC 只在 awaiting 状态下才写，但最好声明锁要求，或在 README 里说明原因。
- 好的方面：经理决策会校验 `claim.manager` 身份；用 `skip_timer` 提供测试用的升级入口；重复提交用 `request_id` + `ignore_already_started` 正确处理。
- 如果按 skill 的 python/error-handling.md 用「start 后有上限地调用 `wait_for_attribute_match`」，就能避免 controller 自己写 sleep 轮询。

16/16
