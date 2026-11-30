# C6-print-order / 5b39072c 评分笔记

- 整体质量高：`DispatchPhotos` 用 Join `fork` 按照片数开分支，`RenderPhoto` 在 Execute 里调用真实的 render 服务后 `end_branch`，`PackOrder` 用 `for_all_branches` 等全部分支，在 Execute 里组装 `PackingSummary` 并 `graceful_complete`，同时写 `order-state` Attribute。
- 时间预算正确：method 与 heartbeat timeout 都是 320s（覆盖 5 分钟的静默调用），retry `total_duration` 3600s，加上 `on_execute_failure_proceed_to(RecordRenderFailure)` 失败路由，耗尽后分支以 `result: None` 结束，订单最终 force_fail 并列出 `failed_lines`。
- Rust 的 blocking reqwest 无法感知取消，但已设置 305s client timeout 和 10s connect timeout（推荐项，已满足）。
- 未发现 Dex 规则违规。
- 服务日志中 `smoke-...-200 / photo-0` 被 applied 两次：check.py:33 故意让最后一张照片复用 `photo-0`（尺寸与纸张不同），是两个不同的打印行，不是重复渲染。
- Flow ID 是 `print-order-<sha256(order_number)>`，由订单号派生，满足第 7 项；可读性不如直接拼接订单号（未计分）。
- rubric 未覆盖的优点：controller 在启动前校验输入，用 `request_id` + `ignore_already_started` 实现提交幂等；`PackOrder` 防御性检查报告数量与索引；Worker 预留 202 个 slot 以支撑 200 个并发分支。
- rubric 未覆盖的风险：README 承认连接丢失这类结果不明确的情况可能重复调用 render（服务没有幂等 key），总结里仍然每个位置只出现一次，符合要求。
- 无失败项，因此没有需要补的 skill 指导。

11/11
