# 587f7478 / C6-print-order 评分笔记

- 整体质量高：`SplitOrder` 用 Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`CollectRenders` 用 `for_all_branches` 等待，再用 `branch_results` 构建 packing summary 并 `force_complete`，与参考设计一致。
- render 调用在 Execute 中，method timeout 6 min、heartbeat timeout 7 min 覆盖 5 分钟静默调用；retry total_duration 1 小时，并有 `on_execute_failure_proceed_to(&RecordRenderFailure)` 失败路由，且失败分支也用 `end_branch` 汇报一次。
- ureq 是阻塞 I/O，无法观察取消，但设置了 `timeout_global(330s)`（小于 method timeout），符合推荐。
- 未发现 Dex 规则违规。
- 服务日志：503 故障后各照片独立重试，未出现 applied_more_than_once，其他照片未被重渲染，佐证分支独立重试。
- rubric 未覆盖的优点：controller 用 `request_id` + `ignore_already_started` 实现重复提交幂等；校验 1..=200 张照片与 photo_id 唯一。
- rubric 未覆盖的点：任一照片一小时后仍失败时，order 置为 `failed` 并 `force_fail`，不产出 run output，只通过 `FAILURE_REASON` Attribute 暴露原因；这是合理的业务假设，已在 README 说明。
- 小瑕疵：定义了 `GetOrderState` RPC 但 controller 未使用（冗余，不影响正确性）；Flow ID 直接用 order number，没有加 `print-order-` 前缀，跨 Flow 类型冲突风险略高（不计分）。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 11/11
