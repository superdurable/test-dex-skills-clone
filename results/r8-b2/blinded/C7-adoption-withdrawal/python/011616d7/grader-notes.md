# 011616d7 · C7-adoption-withdrawal 评分说明

- 总体：质量高。HomeVisitFlow 是独立的顶层 Flow，用稳定 Flow ID `visit-<app>` 通过 Client 启动，结果经 `report_visit_result` RPC 发布到 `visitReports` Channel 送回（属于 rubric 列出的等价替代方案），另有 12 小时 reconcile 从访视 Flow 的 Attribute 读取结果作兜底。compile 和 visualize 都通过。
- 撤回：两个等待 Step 都把 `WITHDRAWALS` 声明在最前；`AwaitVisit` 里的 reconcile Timer 按 canonical order 会赢同一时刻的平局，但 Execute 用 `execute_load_channels` + `pending_messages` 先检查待处理的撤回，所以撤回仍然胜出。比照参考答案（SubFlow 天然排在 Channel 之后），这种做法更绕，但正确。
- StopFlow 写在 `WithdrawApplication.execute` 里，not found / not active / closing 都当作已结束处理；只有 describe 确认被 CANCELED 时才写 `stoppedVisitNumber`，所以重试时幂等。
- 21 天上限：所有启动方（申请和合作方）共用 `visit_start_options` 的 Flow timeout，`handle_timeout` 记为 fail 后结束。
- 没有发现严重的 Dex 规则违规。最值得注意的设计问题：如果访视在 `StartHomeVisit` 的 Execute 提交 `visitNumber` 之前就完成，`report_visit_result` 会因为 `VISIT_NUMBER` 为空拒收报告，申请要等下一次 12 小时 reconcile 才能拿到结果。结果不会丢，但会延迟。
- Client 通过构造函数传入的 provider 注入，`Shelter.client` 在构造之后才赋值。参考答案也用这种 holder 模式，所以不扣分；不过严格看仓库的 DI 规则，这属于构造后接线。
- rubric 没覆盖到的优点：合作方直接启动访视时也有 21 天上限；`decide_application` 只在 awaiting_decision 状态下接收决定；撤回 RPC 拒绝已关闭的申请。
- rubric 没覆盖到的缺点：reconcile Timer 和访视报告 RPC 都是在重复实现 SubFlow Condition 本来就提供的「等子 Flow 结果」；按 skill `patterns.md#cancel-with-child-flows` 用 SubFlow，会更简单，也没有上面的竞态。
- 这次没有失败项，所以没有因未遵循某条 skill 指引而失败的条目。

rubric_passed/rubric_total: 14/14
