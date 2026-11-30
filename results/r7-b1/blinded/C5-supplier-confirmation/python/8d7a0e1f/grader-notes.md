# C5-supplier-confirmation / 8d7a0e1f 评分说明

- 总体质量：较高。compile 和 `dexcli visualize` 都通过。方案按 skill 的 "Close a reply window with an Attribute lock" 写：transactional RPC 和加锁的 Execute 共享 `WINDOW_CLOSED`，`AwaitResponse` 用 AnyOf 让 Channel 和 48h Timer 竞争，`TakeAdmittedResponse` 用 size check 接住 Timer 选中后、Execute 拿锁前提交的答复。fulfilment 用 `context.flow_id` 当幂等 key，结果写进 completion output 和 `OUTCOME` Attribute。Controller 有 request_id 去重、对 lock conflict 做有界重试，run 关闭后的调用会报告给调用方。
- 最严重的问题（第 4 项失败）：确认、拒绝、买方取消共用一个 `RESPONSES` Channel，第一个被受理的动作关闭窗口后，后来的动作只拿到 "closed"。所以同一时刻到达时，先提交的 decline 会赢，违反了 "the confirmation counts"。README 的 "Race limitations" 自己也承认做不到。
- 小问题：`wait_for` 用 `flow_started_at + 48h - datetime.now()` 算 Timer 时长（purchase_order.py:41）。它没有违反确定性，但没有必要：起始 Step 直接用 `Timer.by_duration(48h)` 就行。`OUTCOME` 在 fulfilment 之前就写成 "confirmed"，所以 read 可能在交给 fulfilment 之前就看到已确认。
- rubric 遗漏的好处：rubric 不要求 reply window，这个方案却用 skill 推荐的锁消除了两个问题。一是答复被告知 accepted、实际却被忽略；二是两个答复都被告知成功、只有一个算数。
- rubric 遗漏的坏处：Timer 触发后、Execute 拿锁前提交的答复仍然能赢（skill 认为这是刻意的取舍，所以第 3 项判过）。业务方可能认为这已经超过 48 小时。rubric 没有区分这一点。
- 能避免失败的 skill 指引：Decision with Deadline 写了 "Declare the decision Channels in business priority order"，Arbitrate by business priority 也说明 "first response wins" 是另一种策略。按这些指引，确认和拒绝应该用两个 Channel，确认在 AnyOf 中先声明，或者按 "Rank every event admitted before the decision closes" 做裁决。
- rubric_passed/rubric_total: 12/13
