# C6-print-order / e7cf889e 评分说明

- 整体质量较高：Rust 解答用 Join `fork` + `go_to_many` 每张照片一个 branch，`for_all_branches` 等待全部，`PackOrder` 汇总后 `graceful_complete`；编译和 `dexcli visualize` 都通过。
- 渲染调用在 `RenderPhoto.execute`，retry `total_duration` 1 小时，method/heartbeat timeout 310s 覆盖 305s 的 blocking `reqwest` client timeout（阻塞调用设了 client timeout，符合推荐）。
- 最严重的 Dex 规则问题（item 10 失败）：`src/print_order.rs:219-247` 用 `SystemTime::now() - context.first_attempt_at()` 算剩余时间，并把 HTTP timeout 设为 `remaining.min(RENDER_TIMEOUT)`。Dex 的 `total_duration` 只在 attempt 失败后检查、从不结束正在运行的 attempt（见 `dex-sdk` 1.45.8 `RetryPolicy::total_duration` 文档）；这里把临近期限的 attempt 截短，丢弃了重试预算本来允许的成功结果。
- 另有一个 `remaining.is_zero()` 守卫在期限后直接报告失败：锚定在 Dex 的 first attempt 时间、只阻止同一期限后的新 attempt，属于结果等价，只记录不扣分。
- 失败路径：`on_execute_failure_proceed_to(&RecordRenderFailure)` 报告失败结果，`PackOrder` 再 `force_fail` 并写 `Failed` 状态，比 reference 更完整（rubric 未计分）。
- 控制器用 `IdReusePolicy::Disallow` + `ignore_already_started` + 基于订单内容的 `request_id`，Flow ID 是订单号的 sha256；读取摘要走 Attribute 而非 wait-for-result，rubric 允许。
- 服务日志里 `verify-retry-8a5ac114/healthy` 被 applied 两次，是 agent 测试中两张同 `photo_id`、不同 `paper_type` 的照片，不是重试导致的重复效果；但服务的业务键只有 `(order_number, photo_id)`，同 ID 照片会被服务视为同一键，rubric 没覆盖这点。
- `.local/expiry/` 是把 `RETRY_WINDOW` 改成 6s 的验证副本，不影响评分。
- 可避免失败的 skill 指引：重试预算交给 Step retry policy 的 total duration 加失败路由，不要用时钟自行缩短正在运行的 attempt（clock / retry budget 规则）。

10/11
