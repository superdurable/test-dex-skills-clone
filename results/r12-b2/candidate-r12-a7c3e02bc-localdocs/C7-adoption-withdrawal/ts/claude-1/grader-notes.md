# C7-adoption-withdrawal / a4189767 评分笔记

- 整体质量高：HomeVisitFlow 是独立顶层 Flow（visit 号 = Flow ID），申请 Flow 通过 Client 以稳定 ID 启动，visit 结果经 `recordVisitResult` RPC 写入 Channel 返回，另有每日 reconcile Timer 兜底读 visit 终态，符合 skill 中「child 不一定会 report，保留 parent 的 reconcile Timer」的规则。
- 21 天 Flow timeout 封装在 `startHomeVisit`，申请和合作机构启动共用；`handleTimeout` 记录 timed-out 后结束；`StopFlow` 在 Execute 中，not found / not active / closing 视为已停止；Client 通过构造函数注入。
- 撤回优先：withdraw / decide RPC 与 `ApplyVisitResult`、`ApplyDecision` 共用 `statusLock`，withdraw 在同一 commit 里写 `status=withdrawn` 并 publish；Channel 声明顺序也让撤回赢 tie（定义 (b)）。
- 最值得注意的问题（未扣分）：`decide` RPC 在锁内只 publish，不记录结果，却返回 `accepted: true`；之后在 `ApplyDecision` 提交前到达的撤回仍会推翻该决定。设计按「decided = 已被 ApplyDecision 记录」定义（README 已说明），属 skill 中「locked round 对窗口关闭前的事件排序」的合理变体，但 RPC 返回值容易让 counselor 误以为已生效；按 skill 的 reply-window 写法在 decide RPC 内同 commit 记录 approved/declined 会更干净。
- 小瑕疵：`AwaitHomeVisit` 注释说「声明顺序即优先级」，忽略了 ready Timer 会先被选中（skill patterns.md「Arbitrate by business priority」已写明），不过 Timer 只触发 reconcile，`ApplyVisitResult` 在锁内先查 withdrawn，所以不影响结果。
- 小瑕疵：申请若不带 initialAttributes 启动，`visitNumber` 为空，`StopVisitAndWithdraw` 会跳过停止 visit；controller 总是带上，实际不会触发。
- Rubric 未覆盖的优点：visit 团队 stop / retry（`ALLOW_IF_PREVIOUS_FAILED`）和合作机构直接启动都实现了，且停止 visit 时还通知 visit service 取消。
- visualize 两个 `unused_resource` warning（applicant / animal Attribute 只在 initialAttributes 中写入），无害。

rubric_passed/rubric_total: 14/14
