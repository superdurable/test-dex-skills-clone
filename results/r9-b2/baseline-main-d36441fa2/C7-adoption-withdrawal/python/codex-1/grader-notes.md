# ee7f00a0 / C7-adoption-withdrawal 评分笔记

- 总体：业务行为全部正确。HomeVisit 是顶层 Flow，由 StartHomeVisit 用稳定 Flow ID `adoption-<n>`、Request ID 和 21 天 Flow timeout 启动；结果通过 `record_visit_result` RPC 回报，并用 1 分钟 reconcile Timer 兜底，基本照着 skill「Child jobs with their own identity」来写。
- 撤回和柜员决定用的是「Attribute 记录 + 共享 wake Channel（`APP_WAKE`）」，没有用专门的 withdrawal / decision Channel。RPC 和做决定的 Execute 共用 `APP` lock，Execute 先检查 `WITHDRAWING`，所以撤回在所有并发情况下都胜出，保证和 rubric 指定的机制等同，判为通过。
- 停 visit 用的是带 run ID 的 `stop_visit` RPC，没有用 Client `StopFlow`。skill flow.md 明确建议只停已认领的 run 时这样做，判为通过。
- 没有严重的 Dex 规则违反。dexcli 有 2 个 `lock_requirement_not_declared` warning（`application` / `visit` 没有声明 `writes_require_lock`），不是 error。
- 次要风险：`StopWithdrawnVisit` 不持 `APP` lock 却读改写 `APP`（process.py:390-420）。这时状态已是 `WITHDRAWING`，其他 RPC 都不会写，实际上丢不了更新，但要靠这个推理才看得出来。同一个 Execute 里还有 `wait_for_flow(10s)`，可能超过默认 heartbeat timeout，触发一次 Step 重试（没有核实 SDK 默认值）。
- rubric 没有覆盖的缺点：设计明显过度复杂，包括双次 `describe_flow` 确认 run ID、partner 重开 visit（`retry_id`）、`invoke_with_lock_retry` 客户端重试循环、`VisitResult` 的 6 种状态，可读性和可维护性差；状态放在一个复合 `ApplicationState` Attribute 里，每次都整体重写。
- rubric 没有覆盖的优点：partner 直接启动同样带 21 天上限；保留了 visit 编号前缀命名空间；stopped 编号只在确认停掉后才记录；迟到的回报会被幂等地忽略。
- 若遵循 skill「Cancel with child Flows」的简单写法（cancel Channel 排在 AnyOf 第一位），代码量可以少一半以上，lock warning 也会消失。
- rubric_passed/rubric_total: 14/14
