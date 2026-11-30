# e0fddfcd / C6-print-order 评分笔记

- 总体质量高：Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等全部分支，再用 `branch_results` 生成 `PackingSummary` 并 `graceful_complete`，与参考设计一致；compile 和 visualize 都通过。
- 失败路径处理得当：`on_execute_failure_proceed_to(RecordRenderFailure)` 让重试耗尽的照片也通过 `end_branch` 报告一次，其他照片不被拖住；`PackOrder` 还校验了行号集合。
- 最严重的 Dex 规则问题：无硬性违规。`RenderPhoto.execute`（photo_print_order.py:148-155）用 `datetime.now()` 和 `context.first_attempt_at + 1h` 自算剩余预算并 `asyncio.timeout(remaining)`，与 `RetryPolicy(total_duration=1h)` 的语义（从首次 hand-out 起算、并会切断进行中的 attempt）等价，属于冗余的 result-equivalent 用法；仅 Worker 与 Server 时钟偏差会带来微小差异。
- 状态读取用了 `ORDER_STATE` Attribute（start 时用 `with_attribute` 置为 rendering），而不是 describe + wait-for-result；rubric 允许此替代，但 controller 没有读取 run 输出本身。
- Flow ID 用 `sha256(order_id)` 而非可读的 `print-order-<orderNumber>`，仍由订单号派生，但运维排查不如可读 ID 方便（rubric 未扣分）。
- rubric 未覆盖的优点：`request_id` + `ignore_already_started` 让重复提交幂等；`render_id` 由 Flow ID + 行号派生，重试复用同一 provider 身份；Worker 并发设为 `MAX_PHOTOS + 1`，保证 200 张照片能真正并行。
- rubric 未覆盖的不足：订单号未进入 Flow 输入（只在 Flow ID 的 hash 里），summary 中看不到订单号；README 的本地运行说明偏长。
- 若遵循 SKILL.md 中 "Deadlines that trigger work are durable Timers / 预算交给 StepOptions retry total duration" 的指引，可去掉 Execute 内的自算时钟预算，代码更简洁。

11/11
