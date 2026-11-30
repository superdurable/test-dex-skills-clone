# 883de87b C6-print-order 评分说明

- 总体：设计正确且贴近参考。`StartRendering` 用 Join `fork` 给每张照片开一个 `RenderPhoto` 分支，`end_branch` 上报一次结果，`AwaitRenders` 用 `for_all_branches` 等全部分支并 `graceful_complete` 输出 summary。真实调用了 render 服务（`httpx` async，`order_flow.py:101-113`），services-log 里 12 张照片各 applied 一次，3 次 503 只重试了出错的照片。
- 时间预算正确：method/heartbeat timeout 6 分钟（大于 5 分钟），retry total_duration 1 小时，client timeout 5.5 分钟，async handler 可被取消。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（9 个 error）。4 个 Step 都缺 `dex:group` 和 `dex:explanation`；`fork` 的 builders 先放进变量（`order_flow.py:133-139`），analyzer 报 `dynamic_step_target`，`RenderPhoto` 和 `RenderPhotoFailed` 因此被判为不可达。skills `python.md` 的 "Dex Web metadata" 和 SKILL.md "fix every dexcli visualize error diagnostic before handoff" 写明了这两点，照做即可避免。
- rubric 没覆盖的问题：照片重试 1 小时仍失败时走 `RenderPhotoFailed`（`dead_end`），Join 永远等不齐，订单一直停在 "rendering"，Flow 也不会关闭；只有 `failed-photos` Attribute 能看出失败。状态没有 "failed" 值，staff 读到的 "rendering" 有误导。rubric 不要求失败路线，所以不扣分。
- rubric 没覆盖的好处：`FAILED_PHOTOS` 的 read-modify-write 用了 `execute_lock_attributes` 加锁（`order_flow.py:76`）；start 用 `request_id` 和 `ignore_already_started` 防重复提交；controller 校验 1..200 张。
- 小瑕疵：Flow ID 直接用 order number，没有类型前缀（仍算由订单号派生）；`RenderResult` 带 `index` 用于排序，无害。

11/11
