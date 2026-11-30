# 70ffd3b7 / C6-print-order 评分笔记

- 总体质量：很高。采用 Await Parallel Steps 模式（Join fork + go_to_many + end_branch + for_all_branches），与参考设计一致；编译和 `dexcli visualize` 均通过，无诊断。
- 每张照片一个 `RenderPhoto` 分支，分支输入只带本张 `PhotoSpec` 和 `JoinRound`（`src/orders/flow.rs:50-55`），重试互不影响；`end_branch` 与渲染在同一 Execute，结果恰好上报一次。
- 重试与超时合理：15 分钟 method/heartbeat timeout 覆盖"几分钟一张"，`total_duration` 一小时；外部调用带稳定幂等 key（flow_id + photo_id）。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：重试耗尽后 `on_execute_failure_proceed_to(RecordRenderFailure)` 写入 `failed` 状态和原因再 `force_fail`，让员工能看到失败订单；控制器用整单摘要作 `request_id` 并 `ignore_already_started`，重复提交幂等；启动时 `initial_attribute` 设置 `rendering`，避免读到空状态。
- rubric 未覆盖的小瑕疵：控制器只读 Attribute，没有用 describe 或 wait-for-result 读取 run 状态和输出（rubric 允许，不扣分）；`AwaitInput.photo_ids` 携带全部照片 ID（最多 200 个，有界，仅用于排序摘要，可接受）；`order_view` 在 Attribute 缺失时默认显示 `rendering`，若 Flow 不存在会误报为渲染中。
- 无失败项，无需对应 skill 指引。

rubric_passed/rubric_total: 11/11
