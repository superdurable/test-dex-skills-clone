# a9c6138c / C1-expense-approval 评分说明

- 总体质量高：单一 `ExpenseClaimFlow`，`Intake` 用 `<= 500` 分流；`AwaitManager` 用 `Wait.any_of(Channel.for_one, Timer 3 天)` 并在 Execute 里用 `has_timer_fired` 升级；`AwaitFinanceDirector` 只等 Channel；`Reimburse` 在 async Execute 里调用提供的 payroll 服务，reference 为 `expense-claim-<claim_number>`，重试 14 天并有 `MarkPaymentFailed` 失败路由。
- 并发设计正确：`decide_claim` 与两个等待 Step 的 Execute 共用 `stage` Attribute 锁，RPC 原子地检查 stage、写 `decided` 并 publish；Timer 与决定竞争时先看 `stage == decided`，已接受的经理决定仍然有效。
- 落败方收到的是 `DecisionReceipt(accepted=False, reason)` 而不是异常；按 rubric 第 5 项的可接受替代（原子检查并记录，第二个调用方被告知）判为通过。
- services-log 佐证：`timeout_after_apply` 之后同一 reference 重试只算一次（duplicate），`unavailable` 三次后 applied；`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，5 个 Step 都缺 `dex:group` 和 `dex:explanation` 指令（10 个 error）。rubric 没有覆盖这一点。遵守 skill `dex-app-builder/SKILL.md` 第 496 行“fix every `dexcli visualize` error diagnostic before handoff”以及 `references/fdg-authoring.md` 第 48-49 行的指令示例即可避免。
- 另有 3 个 `lock_requirement_not_declared` 警告（`status`/`stage`/`decision` 被 RPC 与 Step 写入）。实际无竞争：`Intake` 与 `Reimburse` 写入时 RPC 必然因 stage 不匹配而拒绝且不写，但没有声明 `writes_require_lock`。
- rubric 未覆盖的小问题：经理身份按 `claim.manager` 校验，财务总监身份不校验（README 已说明假设）；controller 中 `FlowAlreadyStartedError` 分支只在 request_id 不同时触发，README 说“重复提交报错”与代码（同 request_id 时返回已有 run）略不一致；`MANAGER_DEADLINE` 在 import 时读环境变量，生产默认值为 3 天，可接受。
- 无 sleep、轮询或外部调度；WaitFor 只返回 Condition；RPC 不调用 payroll。

rubric_passed/rubric_total: 16/16
