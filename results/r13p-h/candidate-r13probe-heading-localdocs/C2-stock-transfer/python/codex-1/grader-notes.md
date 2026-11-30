# e8fc476c / C2-stock-transfer 评分说明

- 总体：质量较高。`CheckStock` 先读库存，库存不足时以 refused 结束；四个阶段各自是一个 Step，每个都配 1 小时 `total_duration`，失败经 `on_execute_failure_proceed_to(BeginReversal)` 走补偿；reference 由 `flow_id` 加阶段名生成，稳定且每个操作不同；`transfer-state` Attribute 能区分四种状态；controller 用 Client 启动并读 Attribute。服务日志中没有同一 key 被应用两次的情况。
- 最严重的 Dex 规则问题（第 13 项）：`forward_time_left`（transfer.py:85-90）和 `ReverseOperations.execute`（transfer.py:238,250）用 `datetime.now()` 和自定义 deadline 算出剩余时间，再拿它当 HTTP timeout（warehouse.py:21 `min(REQUEST_TIMEOUT, timeout)`）。到最后 8 秒时，正在进行的 attempt 会被截断并记为失败，而 SDK 文档写明 `total_duration` "does not end a running attempt"。deadline 锚定在 `first_attempt_at`，由 Dex 打时间戳，"到期后不再发起新 attempt"这部分与结果等价，只做记录不扣分；扣分的是截断这一点。
- 补偿设计：没有直接用 Step retry，而是自己写循环：`ReverseOperations` 用 try/except 吞掉 `WarehouseError`，然后每 15 秒 `go_to` 自身，直到固定的 1 天 deadline。效果与 1 天重试相同，第 7 项通过；但一天内会产生几千个 Step execution，history 会膨胀。`wait_for` 中 Timer 时长依赖时钟（`min(delay, remaining)`），只在接近 deadline 时缩短最后一次等待，与结果等价，只做记录。
- 第 5 项通过，但要注意：一轮里某个靠后阶段的 undo 失败后，还会继续 undo 更早的阶段，所以失败时不严格按逆序执行，最终状态仍然正确。rubric 没有区分这种情况。
- rubric 未覆盖的优点：失败阶段本身也会被 undo，覆盖了 `timeout_after_apply`；补偿到期仍有未确认的 undo 时会写入状态；`RecordUnconfirmedReversals` 兜底；README 说明了库存检查存在 TOCTOU 风险。
- rubric 未覆盖的缺点：controller 的 `request_id` 是请求 payload 的 sha256，不同 transfer ID、相同 payload 会得到同一个 request_id（不计分）。
- 可以避免失败的 skill 指导：core/step.md:152 写明 "keep trying for up to X" 用 retry total duration 加 failure route 实现，"the Step needs no deadline guard of its own"；core/step.md:155 写明 call timeout 应按 `context.deadline`（attempt deadline）设定，不要用自定义的业务 deadline。

13/14
