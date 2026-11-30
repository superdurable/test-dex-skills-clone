# 8ac10898 / C1-expense-approval 评分笔记

- 总体质量：高。TypeScript，compile 与 `dexcli visualize` 均 pass。设计采用 reply window：`submitDecision` 为 transactional RPC，持有 `decision-window` 锁，在一次提交里检查 phase/身份/`decided`、置 `decided` 并 publish；等待 Step 用 `Wait.anyOf(Channel, Timer 3 天)`，Execute 同样持锁，用 `hasTimerFired` 分支。
- 亮点（rubric 未覆盖）：Timer 触发后、Execute 拿锁前被接受的经理决定由 `TakeLateManagerDecision` 接走，不丢决定也不卡死（skill 规定 ready Timer 优先选中，channel 消息未被消费）；RPC 校验 `userId` 等于该 claim 的经理或财务总监，不只信任 role 字段。
- 支付：`PayClaim` 在 Step Execute 中，reference 为 `expense-claim-<claimNumber>`；重试 5 次/5 分钟后经 `MarkPaymentDelayed` -> 15 分钟 Timer -> 回到 `PayClaim` 无限循环，覆盖"宕机数小时"，状态显示 `payment: "delayed"`。
- 最严重的 Dex 规则问题：无。
- 小问题：状态里 awaiting 只有一个 `state: "awaiting-decision"`，经理/总监靠 `pendingDecider.role` 区分（按值整体仍不同，判 pass）；`executeFailure` 对不可重试的错误也会无限循环重试；workspace 留有 `.dev/` 运行状态和 pid 文件。
- rubric 遗漏：未检查审批人身份（本解答做了）；未检查 Timer 与决定同时到达的竞态（本解答处理正确）。
- 对应 skill：reply window 与 "Ranked events" 规则（SKILL.md）、Decision with Deadline 模式、TypeScript primitives 的 `ExecuteFailure.proceedTo` 均被正确遵循，无失败项。

rubric_passed/rubric_total: 17/17
