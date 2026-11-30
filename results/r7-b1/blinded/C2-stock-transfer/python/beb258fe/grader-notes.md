# beb258fe / C2-stock-transfer 评分说明

- 整体质量高：check 加四个 stage 各占一个 Step，每个 stage 的 1 小时 `RetryPolicy`（`maximum_attempts=0` 加 `total_duration=1h`）带自己的 `on_execute_failure_proceed_to`；按 stage 分开的 reversal Step 从失败的 stage 开始倒序撤销，重试窗口为 1 天，最后 `force_fail`。
- 幂等设计正确：每个操作的 reference 是 `{transfer_id}/{stage}`，撤销是 `{transfer_id}/{stage}/reversal`；撤销失败的那个 stage 时依赖 warehouse 的约定「没应用过就是 no-op」，覆盖了「超时但其实已经写入」的情况。
- 状态可读：`transfer-status` Attribute 在 start 时设为 in_progress，Step 再设为 refused、completed 或 failed；controller 用 `Client.get_attributes` 读取。start 用 `request_id`（请求内容的 hash）加 `ignore_already_started` 去重重复的 start，超出了 rubric 的要求。
- 额外的好设计：reversal 自身重试 1 天仍失败时进入 `ReversalIncomplete`，状态是 failed，detail 写明需要人工修复，这个情况 rubric 没要求。
- 最严重的 Dex 规则问题：没有违规。小缺陷（不计分）：`CheckSourceStock` 有 1 小时重试，但没有失败路由，`get_stock` 连续失败 1 小时后 run 会失败，而 `transfer-status` 还是 in_progress，员工看到的状态和 run 实际结果不一致。
- rubric 漏掉的点：没检查 check Step 重试耗尽后的状态，也没检查 reversal 本身耗尽后的处理（本解法处理了）。
- 对应的 skill 指引：`dex-app-builder/references/core/flow.md:201`（每个外部副作用都要决定重试耗尽之后怎么办）和 `core/patterns.md:1039`（graph 要列出每条 retry exhaustion 路径）。如果在 check Step 上也照做，就能补上上面那个小缺陷。

14/14
