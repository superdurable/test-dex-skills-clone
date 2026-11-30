# C19 grader notes (64f8d77b)

- 整体质量较高：顶层 `SheetGradingFlow` 用稳定 Flow ID（grading number）由 `StartGrading` 通过 Client 启动，`AwaitGrade` 用 `ChannelMap` 回报加 60 秒 reconcile Timer 持久等待；10 个 `TakeSheet` worker、共享 `COUNTS` lock、`force_complete_if_channels_empty` 覆盖两个 waiting Channel，结束规则和 2,000 上限都成立。两个 Channel 应对默认 1,000 条 pending 限制，做法正确。
- 最严重的问题：`OpenSession`（flows.py:318）不读已有的 `COUNTS`，直接从 `SessionCounts()` 开始覆盖。session 启动后、第一个 Step 执行前，station 通过 `submit_sheets` 送来的 sheet 已发布到 Channel 并计入 `COUNTS`，随后被清零：
  - 首批为空时 `OpenSession` 直接 `graceful_complete`（flows.py:326-328），这些 sheet 丢失；controller 也不拒绝空首批（demo.py 就用 `[]` 启动 S2）。rubric 第 2 项因此失败。
  - 首批非空时 waiting 计数少算 k，最终变成 -k，`FinishSheet` 的 `counts.waiting == 0` 永远不成立，session 永不结束，2,000 上限也可能被超过。rubric 第 5 项只检查了 `TakeSheet`/`FinishSheet` 的机制，没覆盖这个启动时的计数重置。
- rubric 未覆盖的优点：sheet 去重（`received-sheets` AttributeMap + 按需 load）、评分失败走 `RecordGradeFailure` 仍释放名额、regrade 与 lookup 操作、子 Flow 6 小时 timeout 兜底。
- rubric 未覆盖的小问题：`visualize` 报 `lock_requirement_not_declared`（`session-counts` 未声明 `writes_require_lock`，虽然所有写入方实际都持有同一把 lock）；waiting 数来自锁内计数而非 Channel size，从 WaitFor 消费到 Execute 之间会短暂多算 1，但偏保守，不影响正确性。
- 可避免失败的 skill 指引：参考设计和 short-lived parent 模式要求第一个 Step 用与 RPC 相同的原子结束规则处理空首批（`ForceCompleteIfChannelsEmpty`，fallback 启动 worker），并在已有计数上累加而不是重置；controller 在启动前拒绝空首批同样可行。
- 8/9
