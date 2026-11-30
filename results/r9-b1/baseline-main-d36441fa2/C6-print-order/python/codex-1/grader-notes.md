# C6-print-order / c4fb67ff 评分说明

- 总体质量高：`DispatchPrints` 用 Join `fork` + `go_to_many` 按照片数量开分支，`RenderPhoto` 在 Execute 里渲染，带 1 小时 `RetryPolicy(total_duration)` 和 10 分钟 Execute timeout；`PackOrder` 用 `for_all_branches(round)` 等齐所有分支，从 `branch_results` 生成 `PackingSummary` 并 `graceful_complete`。设计与参考答案基本一致。
- 每个分支只带自己的 `Photo` 和 `JoinRound`；结果只经 `end_branch` 报告一次，重试不会重复；Join 和 `ORDER_STATE` 都在 `PersistenceSchema` 里。
- controller 用 Flow ID `photo-order-<sha256(order_id)>` 启动，`request_id` + `ignore_already_started` 让重复提交幂等；读状态和摘要用 `get_attributes(ORDER_STATE)`，run 关闭后也能读。
- 客观检查：job.json 记录 compile=fail（原因未记录，只有 venv Python 3.13 的说明），visualize=skipped。按要求没有重跑。代码用到的 API（`first_attempt_at`、`on_execute_failure_proceed_to`、Join 方法、`with_attribute`）在固定的 dex-python-sdk 1.45.17 里都存在，agent 自己的运行日志也显示 200 路并发和单张重试验证通过。
- 没有严重的 Dex 规则违反。轻微问题：`RenderPhoto.execute` 用 `context.first_attempt_at + 1h` 对比 `datetime.now()` 自己做一个代码内截止时间，和 `RetryPolicy(total_duration)` 重复；skills 已移除"代码内业务截止时间"的建议，改为只靠 StepOptions 限定预算（skills CHANGELOG-0.x.md 第 323-324 行）。因为 Execute 结果被记录、Dex 不重放，所以这不算确定性违规，第 10 项仍给通过。
- 轻微问题：设置了 `heartbeat_timeout=10min`，但从不记录 heartbeat，实际只是和方法超时重复。
- rubric 没覆盖的加分项：渲染重试用尽后用 `on_execute_failure_proceed_to(RecordRenderFailure)` 让分支仍然结束，Join 不会卡住，订单标记为 `failed` 并列出失败行号，staff 可读。也可以说这超出了需求范围（需求里没有失败结局），但做法正确。
- rubric 没覆盖的风险：`asyncio.timeout(remaining)` 在预算末尾可能截断一次正在进行的渲染，并把它当成失败；如果只用 RetryPolicy 就没有这个额外的截断路径。
- 能避免上述小问题的 skill 指引：Polling/重试预算"只用 StepOptions 限定"的规则（不写代码内截止时间），以及 heartbeat 只用于确实会记录 heartbeat 的长任务。

rubric_passed/rubric_total: 11/11
