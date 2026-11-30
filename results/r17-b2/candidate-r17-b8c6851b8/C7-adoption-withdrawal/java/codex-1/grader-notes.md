# C7-adoption-withdrawal / ef6698d6 评分笔记

- 总体质量：高，但设计偏重。HomeVisitFlow 是 top-level Flow（Flow ID `visit-app-<n>`），申请 Flow 按存下的业务身份 claim 子 Flow 的 run，再用 Timer 加 `describeFlow` 和 pinned `readVisit` RPC 按 Run ID 读结果，完全按 skill 的“top-level child”模式来。编译和 visualize 都通过。
- 撤回裁决：`withdraw`、`submitDecision`、`ApplyVisitResult`、`DecideApplication` 共用 `application-phase` 锁。决定 RPC 只确认收到，`DecideApplication` 再开 2 秒 durable 窗口后才提交最终结果，README 写明了这个窗口。属于 5(a)/(c)，撤回在所有情形下都赢。
- 停止访视：没有用 `StopFlow`，而是调用 run-pinned 的 `stopVisit` RPC，让访视 Flow 自己在 Execute 里调 provider cancel 后关闭。预订用 `visit-phase` 锁做准入：还没预订就永远不会提交；预订进行中（SUBMITTING）的，等它落定后再 cancel 一次。申请方等子 run 关闭后才关闭。这个保证比 rubric 要求的“StopFlow 加无条件 cancel”更强，所以判通过。
- 最严重的 Dex 规则问题：没有违反评分项的规则问题。最大的隐患是轮询间隔默认 15 秒（`SHELTER_POLL_SECONDS`）。两个 Flow 在 21 天里各会循环约 12 万次 Step 执行，history 和状态调用量都很大；参考答案用 6 小时。
- rubric 没覆盖的问题（负面）：(1) 有一个边缘竞态。原 run 关闭后，员工立即 retry 出新 run，撤回又在申请下一次轮询前到达，这时只会去停原 run，新 run 的访视继续。(2) 只有确认停止（STOPPED）时才写 `stopped-visit-number`；结果为 UNCONFIRMED 时，员工只能从 `claimed-visit` 看到访视号。(3) 申请 Flow 有 10 个 Step、访视 Flow 有 8 个，复杂度远超需求。
- rubric 没覆盖的问题（正面）：处理了合作方抢先启动同号访视的情况（身份匹配才 claim），提供员工 stop 和 retry，retry 换新 booking reference。services-log 里同号重复预订都发生在 cancel 之后的 retry，符合服务语义。
- 对应 skill 指引：减少轮询负担可参考 skill 里长等待用较长 reconcile Timer 的做法；竞态 (1) 可按“Learn a top-level child's outcome from its run status”和 ID reuse 规则，在撤回时按 Flow ID 停最新 run，或者禁止在申请仍绑定时 retry。
- 14/14
