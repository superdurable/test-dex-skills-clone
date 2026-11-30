# 1a46a35b 评分笔记

- 整体：结构不常见。审批由 RPC 直接用 next_steps/with_canceling_steps 推进 Flow，AwaitDirector 等一个永不发布的 Channel 只是占位。并发、角色校验、幂等付款和长时间重试都做对了，但业务判断外移到 controller，还依赖墙钟。
- 最严重的 Dex 规则违反：`EscalateClaim.wait_for` 用 `datetime.now()` 计算 Timer 时长 (expense.py:83)，`decide_claim` 也按墙钟判断是否已升级 (expense.py:50)。WaitFor 必须廉价、确定、可重复，Step/RPC 不能按墙钟做决定。
- 金额分支和初始状态在 controller 里 (controller.py:44)，Flow 只信任外部写入的 status，失去了流程内的自动审批判断 (item 1, 10)。
- 截止时间做成输入字段 `Claim.deadline`，测试把它设成过去时间 (tests/integration.py:28)，按 owner 规则 item 2 不通过。
- rubric 未覆盖：`dexcli visualize` 报 unknown_step_target (expense.py:158)，RPC 里用条件表达式选目标 Step，分析器看不到边；FinishRejected 不可达警告也来自这里。controller 需要 caller 提供 request_id，设计细致。
- 可避免失败的 skill 指引：Deferred choice（`AnyOf(决定 Channel, Timer(3 days))`、Execute 里检查 `has_timer_fired`、用 Client skip Timer 测试，而不是缩短业务截止时间）；core/step.md "WaitFor ... deterministic, safe to repeat"；python/primitives.md 要求用 `context.flow_started_at` 而不是 `datetime.now()`。

rubric: 12/16
