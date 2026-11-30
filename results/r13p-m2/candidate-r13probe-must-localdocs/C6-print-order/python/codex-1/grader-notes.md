# 1d79a12a C6-print-order 评分笔记

- 总体质量高：Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等全部分支，在 Execute 里用 `branch_results` 生成 `PackingSummary` 并 `graceful_complete`，与参考设计一致。
- 渲染调用在 async Execute 中（`print_order.py:132-159`），`execute_method_timeout` 与 `heartbeat_timeout` 均为 6 分钟，覆盖 5 分钟的静默调用；`RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(RecordRenderFailure)` 提供失败路由；`asyncio.timeout(310)` 让调用可被取消。
- 失败路由也通过 `end_branch` 报告一次结果（`result=None`），`PackOrder` 发现失败分支时写 `ORDER_STATE` 为 failed 并 `force_fail`，这比 rubric 要求更完整（rubric 未评分失败路由）。
- 状态与摘要：start 时用 `with_attribute` 设初始 `rendering`，`PackOrder` 在同一次提交中写 `ready` 和摘要；controller 读 Attribute，并在 Attribute 仍为 rendering 时用 `describe_flow` 识别已关闭的 run。读取不依赖 Worker 在线。
- Flow ID 为 `print-order-<sha256(order_number)>`，由订单号确定性派生，满足 item 7；可读性不如直接拼订单号，但不是规则问题。
- services-summary 中 `VERIFY-ef23c358e794/P-0` 被应用两次：验证脚本 `.dex/verification/journeys.py:37-39` 故意构造了同一 `photo_id` 的两行（glossy 与 matte），是两条不同的订单行，不是重试重复渲染。
- 未发现 Dex 规则违规。小问题：Worker 启动强制 `slots > 200`（`controller.py:91-92`），属于过度限制但不影响正确性；`httpx` 客户端 `timeout=None`，由 `asyncio.timeout` 兜底，可接受。
- rubric 未覆盖的优点：用 `position` 保留订单行顺序并允许重复 photo ID；`request_id` + `ignore_already_started` + `IdReusePolicy.DISALLOW` 让重复提交幂等并拒绝内容不同的重复订单号。
- 没有失败项，无需引用 skill 指导。

11/11
