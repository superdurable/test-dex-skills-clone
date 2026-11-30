# 42402c64 / C8-parking-revenue-sync 评分笔记

- 总体质量较高：一个 Flow 对应一份协议，`Schedule` 用 `go_to_many(Schedule, BookExport)` 保持 6 小时节奏。`BookExport` 的超时和重试都设得正确：method 2h11m、heartbeat 2h16m、3 次、总时长 8h。`ExecuteFailure` 路由记录了失败原因。按导出编号建了 `ChannelMap`，决定类 RPC 在 `SYNC_STATE` 锁下先检查再认领，最后用显式的 open-export 计数加 `graceful_complete` 结束协议。
- 最严重的问题：导出数量完全没有做正数校验（rubric 1 不通过）。另外 `AgreementInput.total_exports` 在 Flow 里没有用到，真正起作用的是 controller 启动时写入的 `SYNC_STATE` 初始值。如果不经这个 controller 启动，state 为 `None`，`Schedule.wait_for` 会直接报错。
- 客观检查：`dexcli visualize` 报 `hidden_dex_decision`（flow.py:186），原因是 `RecordOutcome` 的决定藏在 `_finish_or_wait` helper 里。rubric 没有对这一点计分。
- rubric 没覆盖的优点：所有计数集中在一个加锁的 Attribute 里，`BookExport` 本身不持锁，慢的外部调用不会挡住其他分支。httpx 是 async 调用，可以响应取消，还额外设了 2h 的 client timeout。services 日志里没有重复记账，也没有出现同一 key 用多个 reference 的情况。
- rubric 没覆盖的缺点：所有 RPC 和锁步骤都争用同一个整体 Attribute 锁，粒度比按导出编号的 `AttributeMap` 实例锁粗，并发度更低。`failed` 列表里会短暂留着状态为 `retry_requested` 的条目，运维看到的不全是"等待决定"的导出。`TRIGGER` 用一个 Channel 加字符串区分 now/skip，等价，但类型不够明确。
- 能避免失败的 skill 指引：Cron schedule 一节要求在启动 Step 里校验 count 为正、再进入第一次等待（reference 的 `StartAgreement`）。Step 的 Execute 要直接返回 Dex decision，不要放进 helper（visualize 的规则）。
- 11/12
