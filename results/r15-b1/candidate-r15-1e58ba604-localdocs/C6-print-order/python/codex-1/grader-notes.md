# 18a89fda / C6-print-order 评分笔记

- 总体质量高：`DispatchOrder` 用 Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等待全部分支，用 `branch_results` 生成 packing summary 并 `graceful_complete`，与参考设计一致。
- 渲染调用放在 async Execute（`print_order.py:115-131`），method timeout 和 heartbeat timeout 都是 5m20s，覆盖 5 分钟的静默调用；`RetryPolicy(total_duration=1h)` 满足"最多一小时"；`asyncio.timeout(310)` 和 httpx 超时让调用可以取消。
- 超出 rubric 的优点：重试耗尽后 `on_execute_failure_proceed_to(ReportRenderFailure)` 结束分支并记录失败行，其他照片不受影响，最终 `force_fail` 并写 `FAILED_LINES` Attribute；`PackOrder` 校验每个 line 恰好一个结果；controller 用 `request_id` + `ignore_already_started` 处理重复提交。
- 没有发现严重的 Dex 规则违规。
- 需要注意的小问题（不扣分）：Flow ID 用 `sha256(order_number)`，是从订单号派生，但员工看不出是哪张订单；controller 读 summary 用的是 Attribute 而不是 wait-for-result（rubric 允许）；`Join` 和 `Attribute` 定义在模块级而不是 Flow 类属性，功能上没问题。
- 时间预算偏紧：heartbeat timeout 5m20s 只比 310s 的调用超时多 10 秒，Worker 繁忙时余量很小；参考答案用 10 分钟。
- services-summary 里 `repeated-id` 被 applied 两次，查 `.dex-verify/small.json` 是同一订单中两行 photo_id 相同、print_size 不同的输入，是两次独立打印，不是重试造成的重复副作用。
- rubric 没覆盖到的点：重试耗尽后的失败路径（本解答做得好）；服务没有幂等键，丢失响应后可能重复渲染，README 已如实说明。
- 没有失败项，不需要额外的 skill 指引。

rubric_passed/rubric_total: 11/11
