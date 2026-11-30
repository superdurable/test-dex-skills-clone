# ddf7b522 / C7-adoption-withdrawal 评分说明

- 整体质量高：HomeVisitFlow 作为顶层 Flow，由 Step 用稳定 Flow ID（`VISIT-<n>`）和 request ID 启动，结果通过 `record_visit_result` RPC 写入 Channel 并按 run ID 幂等校验，另有 reconcile Timer 读取子 Flow 终态，符合 skill 中“Child jobs with their own identity”的完整做法。
- 撤回竞争处理严谨：withdrawal Channel 在每个 wait 里都排在最前；每个 Execute 先查已加载的 pending withdrawal；`application-state` 锁把 RPC 受理和决定消费串行化，所以即使 reconcile Timer 按规范顺序胜出，撤回也照样胜出。
- 最严重的 Dex 规则问题（第 8 项失败）：visit 用了 `timeout_policy=FlowTimeoutPolicy.HANDLER`（home_visit_flow.py:79）。`handle_timeout` 只 go_to `ReportVisitOutcome`，后者以 `graceful_complete` 结束；但 `CheckVisitResult` 的 6 小时轮询循环仍然活跃，每次都 go_to 自己。GracefulComplete 要等所有活跃 Step 结束，所以一直 pending 的 visit（就是 `SLOW` 这种情况）在 21 天后不会结束，visitor 仍可能被派出。
- 遵守 skill 的 `references/core/flow.md#timeout-handler` 和 patterns.md 的 Graceful timeout 就能避免：“GracefulComplete ... waits until every other active Step ends ... To start closing the Flow when the Timer fires, use the fail or cancel timeout policy”。也可以让 handler 用 ForceComplete 并带上 timed_out 结果。
- rubric 没覆盖的优点：partner 直接启动与 visit team retry（`ALLOW_IF_NOT_RUNNING`）共用同一套 start options；visit 被团队停止后由 reconcile 转成 declined；`decide_application` 在已撤回时拒绝写入。
- rubric 没覆盖的小问题：`StartHomeVisit` 持有 state lock 时调用 Client `start_flow`（外部调用在锁内，虽然有 30s timeout）；visualize 报 `lock_requirement_not_declared`，因为 `withdrawal-requested` 由 state lock 保护，却没有声明 `writes_require_lock`，实际上不构成竞争。
- 反过来，rubric 第 8 项只要求“带 21 天 Flow timeout 启动”。如果只看字面，这份解答会通过；按“同等保证”和 skill 规则判定，本项失败。

13/14
