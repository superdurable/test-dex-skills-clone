# 398e6ba7 / C6-print-order 评分笔记

- 总体质量高：采用 Join fork + `end_branch` + `for_all_branches` 的 Await Parallel Steps 设计，与参考答案同构；每个照片一个 `RenderPhoto` 分支，独立重试（1 小时 `total_duration`，10 分钟 method/heartbeat timeout）。
- API 已对照 dex-python-sdk 1.45.17 源码核对：`Join.fork`、`end_branch`、`branch_results`、`on_execute_failure_proceed_to`、`context.recovery_error`、`StartFlowOptions.request_id` + `ignore_already_started` 用法均正确。
- 未发现严重 Dex 规则违规。分支输入有界（`PhotoJob` 只带 index、单张 `PhotoSpec` 和 `JoinRound`），确定性无问题，Join 已声明在 `PersistenceSchema`。
- 加分项（rubric 未覆盖）：重试耗尽后走 `ReportRenderFailure` 仍 `end_branch`，避免 Join 永久挂起，订单以 `failed` 结束；启动用内容摘要做稳定 `request_id`，同 ID 不同内容会被拒绝；Worker `max_concurrent_tasks=256` 覆盖 200 张照片并发。
- 小瑕疵（不影响评分）：`dexcli visualize` 有 `start_input_unresolved` 警告，因 `PhotoSpec` 定义在另一个文件，Start 输入无法生成表单；controller 的订单号用 `time.time()` 生成，仅为演示；`read_order` 在 Attribute 尚未写入时默认返回 `rendering`。
- rubric 缺口：未检查重试耗尽时的失败路由，也未检查 Worker 并发上限是否足以支撑"同时渲染"；本解答两者都处理得当。
- 无失败项，无需额外 skill 指引。
11/11
