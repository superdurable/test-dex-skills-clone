# 2836ec2c / C6-print-order 评分说明

- 总体质量：很高。设计与参考答案几乎一致：`FanOutPhotos` 用 Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支；`PackOrder` 用 `for_all_branches(round)` 等待全部分支，再从 `branch_results` 生成 packing summary 并 `force_complete`。compile 和 `dexcli visualize` 都通过（0 diagnostics），`.local/demo.out` 显示 200 张照片的订单跑通了。
- 重试预算：Step retry policy `total_duration(3600s)` + `on_execute_failure_proceed_to(RenderFailed)`，失败分支也用 `end_branch` 只报一次结果，没有任何时钟判断，符合 clock judgment。
- 分支输入有界：`PhotoJob` 只带 index、自己的 `PhotoSpec` 和 `JoinRound`。按 index 排序并保留 index，订单里有重复 photo ID 时也不会混淆。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖、做得好的地方：start 用内容 hash 作 Request ID，加 `ignore_already_started`，重复提交同一订单不会重复启动；用 `initial_attribute` 让状态从一开始就有值；Worker `max_concurrent_tasks` 设成 216，保证 200 张照片真正同时渲染；render 调用带了跨重试稳定的 idempotency key（flow_id + index）。
- rubric 没覆盖、可商榷的地方：照片最终失败时整个订单 `force_fail`，不产出 summary。这是对"全部渲染完才算 ready"的合理解读，并且写在 docs/model.md 的 Assumptions 里。`heartbeat_timeout(600s)` 但 Step 不发 heartbeat，效果等于 method timeout，参考答案也是这样写的，不扣分。
- 没有失败项，不需要指出能避免失败的 skill 指引。

rubric_passed/rubric_total: 11/11
