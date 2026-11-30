# C6-print-order / 61685b5f 评分笔记

- 整体质量高：Rust 方案采用 Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等待全部分支后汇总并 `graceful_complete`，与 reference 设计一致；compile 与 `dexcli visualize` 均通过。
- 每个分支只带自己的 `Photo`、行号和 `JoinRound`（`src/print_order.rs:159-164`），结果通过 `end_branch` 在结束分支的同一 Execute 中提交一次，满足 exactly once。
- 额外处理了重试耗尽：`on_execute_failure_proceed_to(&RecordRenderFailure)` 把失败作为分支结果上报，其他照片不受影响，最后 Flow 以 `force_fail` 结束并在 `ORDER_STATE` 中列出失败行；prompt 未规定此行为，属合理补充。
- 控制器：`start_flow_with_options` 以 `print-order-{order_id}` 为 Flow ID，带 request_id 与 `ignore_already_started`；状态读 `ORDER_STATE` Attribute，结果用 `wait_for_flow_with_timeout`。
- 无严重 Dex 规则违规。
- 小问题 1：`execute_method_timeout` 与 `heartbeat_timeout` 都是 300s，且 `RenderPhoto` 从不发 heartbeat；"a few minutes per photo" 的上限情况下（超过 5 分钟）每次 attempt 都会超时，一小时后整单失败。reference 用 10 分钟，余量更大。rubric 第 5 项按"不短于几分钟"判通过，但这是最接近的风险点。
- 小问题 2：`RenderPhoto.execute` 里用 `context.first_attempt_at().elapsed()` 再检查一次一小时窗口，与 `RetryPolicy.total_duration` 重复；Execute 不会被 replay，所以不违反确定性，但属多余代码。
- 小问题 3：`ORDER_STATE` 在 start 时用 `initial_attribute` 设置后，`DispatchPhotos` 又设一次 `Rendering`，冗余但无害。
- rubric 未覆盖：重试耗尽后的业务处理、heartbeat 与 method timeout 的余量、重复 photo ID 用行号区分（方案已处理）。
- 若遵循 skills 中 StepOptions 指导（为长时间静默的 Execute 留足 method/heartbeat timeout 余量，依赖 `total_duration` 而非代码内计时），上述小问题都可避免。
- `.local/recovery-check/` 是 agent 的验证副本（`maximum_attempts(1)`），不是交付代码，未计入评分。

rubric_passed/rubric_total: 11/11
