# 1ed9811d / C6-print-order 评分笔记

- 总体质量高：Rust 实现严格按 Await Parallel Steps 模式（`fork` -> 每张照片一个 `RenderPhoto` 分支 -> `PackOrder` 用 `for_all_branches` 等待），compile 和 `dexcli visualize` 都通过。
- render 调用在 Execute 中，retry `total_duration` 1 小时，method timeout 和 heartbeat timeout 都是 320s，覆盖文档里 5 分钟的调用；blocking reqwest 不能感知取消，但设了 310s 的 client timeout（rubric 推荐项，已满足）。
- 每个分支只 `end_branch` 一次：成功时在 render 同一个 Execute 中，重试耗尽时经 `on_execute_failure_proceed_to(RecordRenderFailure)` 结束分支，其他照片不受影响；`PackOrder` 还校验结果数量和 `line_index` 唯一。
- 未发现 Dex 规则违规。
- services-summary 的 `applied_more_than_once`（photo_id `DUP`）来自 agent 自测订单里两行相同 photo_id，属于两个不同的订单行，不是重试重复执行；README 明确说重复 photo_id 按行各打印一张。但 render 服务的业务键是 `order_number+photo_id`，同一订单里重复的 photo_id 会映射到同一个服务键，这个设计假设没有和用户确认，rubric 也没覆盖。
- 重试耗尽时整个订单 force_fail（不产出部分 summary），与“所有照片都渲染完才算 ready”一致；rubric 没有对失败路线评分，这是一个加分点。
- controller 用 `IdReusePolicy::Disallow` 防重复提交，并区分 Failed/Canceled/Terminated 状态，超出 rubric 要求。
- rubric 未覆盖：worker 默认 201 个并发 slot 以保证 200 张照片真正同时渲染，这个容量考虑合理。
- 无失败项，不需要指出对应的 skill 指引。

11/11
