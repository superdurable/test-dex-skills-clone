# 40fd55e0 / C2-stock-transfer 评分说明

- 整体质量高：CheckStock 只读预检后用 `graceful_complete` 拒绝；四个 stage 各一个 Step，`RetryPolicy(total_duration=1h)`，`on_execute_failure_proceed_to(BeginReversal)`；ReverseTransfer 用 1 天的 retry，按逆序撤销；`TRANSFER_STATE` Attribute 区分 in_progress/completed/refused/failed。compile 和 visualize 都通过。
- 幂等 reference 设计正确：`{flow_id}/{mutation}` 和 `{original}/reverse`，跨重试和 Worker 重启都稳定，每个操作不同。撤销范围包括"可能已经执行但超时"的那个 stage，并在 `warehouse.py` 的 contract 里写明：原操作不存在时 undo 是 no-op 或 cancel。这一点比 rubric 要求的更周全。
- 没有严重违反 Dex 规则的地方。最值得商榷的是在 Step 代码里用 `datetime.now(UTC)` 算出 `DEADLINE` Attribute，再用 `check_deadline` 比较时钟，让超时后的 attempt 直接失败（transfer_flow.py:73-82、217）。skill（dex-app-builder SKILL.md 中 "Deadlines that trigger work are durable Timers"）允许"拿时钟和存下的 deadline 比较"，路由也由 retry 耗尽决定，所以第 13 项判通过。但它和 RetryPolicy 的 total_duration 重复，而且 DEADLINE 在上一个 Step 结束时就设定，起点和 retry budget 的起点（首次 hand-out）不完全一致，属于多余的复杂度。
- rubric 没覆盖、做得好的地方：StartFlowOptions 用请求内容的 hash 作为 `request_id`，加上 `ignore_already_started`，重复提交可以安全去重；stock check 一直不可用时进入 FailStockCheck，不会进入写入阶段；reversal 超过 1 天时记录 `reversal: incomplete`，提示需要人工对账；README 指出真实系统扣减时需要原子库存检查。
- rubric 没覆盖、偏弱的地方：DEADLINE 这个 Attribute 不是业务需要；BeginReversal 依赖 `assert`；reversal 期间 status 仍是 in_progress（README 写明了，可以接受）。
- 没有失败项，所以无需对应的 skill 指引。如果遵循"重试窗口只交给 RetryPolicy 的 total_duration"这一做法，可以删掉 DEADLINE 和 check_deadline。

rubric_passed/rubric_total: 14/14
