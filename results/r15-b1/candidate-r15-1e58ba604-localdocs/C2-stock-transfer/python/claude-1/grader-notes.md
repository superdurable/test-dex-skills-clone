# 7e863150 / C2-stock-transfer 评分说明

- 整体质量高：`CheckStock` 先查库存，不足时以 `transfer-status=refused` 加 `graceful_complete` 结束；四个 stage 各占一个 Step，各自 1 小时 `total_duration` 重试，`on_execute_failure_proceed_to(BeginReversal)`；`ReverseStages` 按倒序撤销全部四个 stage，带 1 天重试，结束时标为 failed。
- 每个 reference 是 `<transfer_id>:<stage>` 和 `<transfer_id>:<stage>:reversal`，跨重试和 Worker 重启都稳定；services-summary.json 里 `applied_more_than_once` 和 `several_references` 都为空，日志里 t6 的倒序撤销也符合预期。
- 没有严重的 Dex 规则违反。
- rubric 没覆盖的优点：stock check 自己也有 1 小时重试，失败时路由到 `MarkFailedBeforeChanges`（什么都没改，标 failed）；撤销 1 天后仍失败时路由到 `MarkReversalIncomplete`，status 为 failed，stage 为 `reversal_incomplete`，提示人工处理；start 用 `request_id` 加 `ignore_already_started` 去重；start 时用 `with_attribute` 把 status 预设为 in_progress。
- 小问题（不扣分）：重试时长来自模块加载时的环境变量 `STAGE_RETRY_SECONDS` 和 `REVERSAL_RETRY_SECONDS`（默认 3600 和 86400），不同 Worker 环境变量不一致时策略会不同，测试便利性换来了一点配置漂移风险。
- 小问题（不扣分）：撤销期间 status 一直是 in_progress（stage=reversing），撤销完成后才变 failed，README 说明了这一点；`BeginReversal` 只是中间一跳，可以省掉。
- 小问题（不扣分）：失败结束用 `graceful_complete(FAILED)` 而不是 `force_fail`，Flow 本身显示为 completed，staff 要读 Attribute 才知道失败；rubric 允许这样做。
- 没有失败项，所以没有需要补的 skill 指引。
14/14
