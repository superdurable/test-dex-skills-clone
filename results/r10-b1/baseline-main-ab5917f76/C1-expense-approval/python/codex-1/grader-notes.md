# 9c0bcf90 / C1-expense-approval 评分笔记

- 总体质量高：Python 实现，单个 `claim-state` Attribute 加 `decision-recorded` Channel，`ClassifyClaim -> AwaitManager -> AwaitFinanceDirector -> ReimburseClaim -> RecordPayment` 结构清楚；compile 与 `dexcli visualize` 都通过。
- 决策 RPC 在 `CLAIM_STATE.lock()` 下检查状态、角色和 `next_approver`，原子地记下结果并 publish；并发的输家拿到 `RpcLockConflictError` 或 "already has a final decision"，controller 退出码 1，满足"必须告知"。
- `AwaitManager.execute` 不看 `has_timer_fired`，而是在同一把锁下重读状态：Timer 与决策同时就绪时也不会错误升级，保证等同甚至更稳。
- 最需要注意的点（不算违规）：`AwaitManager.wait_for`（expense_claim.py:134-135）用 `datetime.now()` 算剩余时长，截止时间锚定在 `flow_started_at + 3 days`。skill 允许"读时间来计算 schedule"，重试时绝对截止不变；与新建 3 天 Timer 相比只提前了 ClassifyClaim 的耗时（Worker 长时间不可用或 time travel 时会更短）。RPC 里用时钟对比已存截止时间拒绝迟到的经理决定，符合 skill "Comparing the clock with a stored deadline to validate a request is fine"。
- `dexcli visualize` 给出 `lock_requirement_not_declared` 警告：所有写 `claim-state` 的地方实际都持有同一把锁，但未声明 `writes_require_lock`；按警告声明即可消除。
- 付款：`ReimburseClaim` 用 `context.flow_id` 作 payroll reference，重试 1 天后 `on_execute_failure_proceed_to(RetryReimbursement)` 冷却 5 分钟再重来，无限覆盖长时间宕机，不会吞错标记已付。
- rubric 未覆盖的点：被拒和已付的 Flow 都 `dead_end()` 而不关闭，Flow 永远保持开启（README 说明是为绕过关闭后的保留期），是有意取舍但会让 Flow 无限累积；参考答案用 `CloseCase` 完成。
- rubric 未覆盖的点：SDK 固定在 `dex-python-sdk==1.37.0`，比当前 registry 版本（1.45.x）旧很多，但属已发布版本。
- 加分项：controller 用内容哈希作 start `request_id` 并配 `ignore_already_started`，相同提交返回同一 run、不同内容报冲突；决策带 `request_id` 支持安全重试；读取经 `get_attributes`，Worker 停机也能读。
- 若遵循 skill 中 `writes_require_lock` 的指导与 completion（GracefulComplete/关闭）指导，可同时消除 visualize 警告和永不关闭的 Flow。
- rubric_passed/rubric_total: 16/16
