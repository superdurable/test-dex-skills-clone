# C6-print-order / 9fe4e048 评分笔记

- 整体质量高：Join `fork` + `go_to_many` 为每张照片开一个 `RenderPhoto` 分支，`CompleteOrder` 用 `for_all_branches` 等全部分支，按 `index` 排序后生成 packing summary 并 `graceful_complete`，同时写 `PACKING_SUMMARY` / `ORDER_STATUS` Attribute。compile 与 `dexcli visualize` 均通过。
- 时间预算正确：method timeout 6 min、heartbeat timeout 7 min 都覆盖 5 分钟的静默调用；retry total duration 1 h 并配 `on_execute_failure_proceed_to(RecordRenderFailure)` 失败路由，失败分支同样 `end_branch`，Join 一定能结束。
- 阻塞的 `ureq` 调用无法感知取消，但设置了 `timeout_global` 5m30s（推荐项，已具备）。
- 调用真实的 provided render service（`DEX_TEST_SERVICES_URL`），没有自写 stand-in；services-log 显示 503 只重试了失败的那张照片（P-2、P-3），每个 business key 只 applied 一次，无重复 effect。
- 没有发现 Dex 规则违规。
- rubric 未覆盖的点（好）：分支输入只含自己的照片；controller 校验 1-200 张照片、用 `request_id` + `ignore_already_started` 做幂等启动；4xx 视为永久失败直接记录失败结果，不浪费重试预算。
- rubric 未覆盖的点（可商榷）：任一照片最终失败时 `CompleteOrder` 写入 summary 后 `force_fail`，订单状态为 `failed`。这符合“全部渲染完才算 ready”，但 prompt 没有定义失败订单的结局，属于合理假设，README 已说明。
- controller 读结果用 Attribute 而非 wait-for-result，rubric 允许。
- 200 张照片 + 1 个等待 Step 远低于单 run 1000 个 active Step 的限制，符合 skill 中 fan-out 上限的指引。

11/11
