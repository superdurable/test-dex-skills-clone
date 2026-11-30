# 950bff8a / C1-expense-approval 评分笔记

- 整体质量高：Python 实现，compile 和 `dexcli visualize` 都通过（3 个 warning，0 error）。金额分支、3 天 Timer 升级、无期限的 director 等待、角色检查、并发决策、稳定 payroll reference 都正确。
- 并发设计扎实：`decide_claim`（transactional，锁 `STATUS`）与 `AwaitManagerDecision.execute`（execute lock `STATUS`）共用一把锁；Timer 获胜但 manager 决策先提交时，转到 `TakeManagerDecision` 消费已发布的消息，不会丢决策，也不会两边都生效。
- 最严重的 Dex 规则问题：没有违反规则的硬伤。较弱的一点：`ReimburseClaim.execute`（flow.py:147）用 `except Exception` 吞掉所有异常，转进 5 分钟 Timer 的无限循环。永久错误或程序 bug 也会一直重试，没有失败路由；而且这绕开了 Step retry policy（skill patterns.md:418 建议少量 attempt 加 backoff，总时长设为最长等待时间）。外部 outage 时会产生大量 Step 执行和 history。
- visualize 的 `lock_requirement_not_declared` warning：`status`/`final-decision` 没有声明 `writes_require_lock`；`ReimburseClaim` 写 `PAID` 时不拿锁，但 RPC 在 approved 状态下不会写，所以不构成实际竞态。
- `start_input_unresolved` warning：`ClaimInput` 定义在 models.py，Dex Web 的启动表单拿不到类型，不影响本题（题目不要 UI）。
- 败方收到的是 `DecisionResult(accepted=False, reason)` 加上 RPC 锁冲突的重试，而不是异常；调用方能看到拒绝和原因，满足"必须告知"，按 item 5 的可接受替代方案判通过。
- rubric 没覆盖到的优点：start 时用内容 hash 作 request_id，配合 `ignore_already_started` 和 DISALLOW，能区分"同一请求重试"和"不同内容占用同一 claim number"（与 skill 中 already-started 的业务身份检查一致）；还校验了 manager 的 actor 身份。
- rubric 没覆盖到的缺点：`PAYMENT_ATTEMPTS` 只是辅助计数；director 没有身份校验（只看自报的 role）；controller 的 `asyncio.sleep` 重试只在客户端，不影响 Flow。
- 如果遵循 skill patterns.md 的 "retry policy covers transient errors ... route exhausted retries with the execute failure route"，就能用 Step retry 加失败路由代替手写 Timer 循环。

rubric_passed/rubric_total: 16/16
