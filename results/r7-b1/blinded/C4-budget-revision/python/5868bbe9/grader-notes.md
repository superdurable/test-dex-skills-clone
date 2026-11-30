# C4-budget-revision / 5868bbe9 评分备注

- 整体质量高：采用 critical-section 模式。StartRound 发布唯一 token 并用 go_to_many 分叉；CheckAdjustment 并行运行；AwaitTurn 用 ForOne 交接；OpenDraft、ComputeFigures、SaveSheet 是三个独立 Step，各自重试 2 次；所有出口（保存、obsolete、RecordApplyFailure）都在同一个 Execute 里记录结果并发回 token。join 用 DONE.for_n(count)，报告既是完成输出，也存成 Attribute。
- 最严重的 Dex 规则问题：controller 的 Flow ID 默认是 `uuid4()`（`budget_round/app.py:53`），demo 用的就是这个默认值。Flow ID 不来自轮次的业务标识，所以重试 start_round 会开出第二个轮次，`request_id` 加 `IdReusePolicy.DISALLOW` 加 `ignore_already_started` 这套去重默认失效。第 10 项判失败。
- 做得好、rubric 没覆盖的地方：check 被拒和 check 重试耗尽（RecordCheckFailure）也计入 DONE，所以 for_n 不会卡住；空列表直接出报告；为 check 和 compute 设了合理的长 execute timeout；fake service 记录事件，测试证明临界区没有交错，也证明保存失败重试时没有重新计算。
- 小问题（不扣分）：`heartbeat_timeout` 等于 execute 超时，等于没有心跳检测；RecordApplyFailure 自己没有失败路由（它不调用外部服务，可以接受）；被放弃的 draft 没有清理（README 已说明）。
- started_at 在拿到 token 的 AwaitTurn Execute 里记录，不在 compute 里，但它就是临界区开始的时刻，符合第 7 项要求的语义。
- 按 skill 指引本可避免的失败：dex-app-builder SKILL.md「Start first. Call StartFlow first with stable identity」和 product-discovery.md「the business identity and the source of the unique Flow ID」。把季度或区域放进 RoundInput，再从它派生 Flow ID，就能通过。

rubric_passed/rubric_total: 13/14
