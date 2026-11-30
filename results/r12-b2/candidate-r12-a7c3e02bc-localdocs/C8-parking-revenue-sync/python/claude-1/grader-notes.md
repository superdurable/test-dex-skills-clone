# C8-parking-revenue-sync / 0e2f958d 评分笔记

- 整体质量高：一个 `ParkingSyncFlow` 对应一份协议。`AwaitNextExport` 用 `any_of(Timer, trigger-now, skip-next)` 等待，再用 `go_to_many` 同时启动导出和下一次等待，所以导出慢不会拖后节奏。账本引用是 `<flow-id>:export:<n>`，重试后不变。重试策略是 3 次，`total_duration=9h`，能覆盖 3 次各 2.5h 的慢尝试。失败时路由到 `RecordFailure`，然后由 `AwaitOperatorDecision` 用按 export 号分 key 的 ChannelMap 等运维决定。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：无。决定 RPC 在 `lock_attributes=(PROGRESS.lock(),)` 下检查并认领（`flow.py:243-262`），每个失败只接受一次决定。
- 和 reference 不同但成立的设计：结束不靠最后一次导出 `GracefulComplete`，而是 `RecordResolved` 加锁计数，`done == total` 且没有待决失败时才 `graceful_complete`（`flow.py:204-205`）。这符合 rubric 第 4 项写明可接受的“显式计数”做法。
- 小瑕疵（rubric 不计分）：
  - `trigger_next_export_now` 和 `skip_next_export` 读 `NEXT_EXPORT` 时没加锁（`flow.py:231,238`）。如果最后一次等待被消费时同时有请求进来，Channel 里可能留下一条无用消息。Flow 随后就结束，所以没有业务影响。
  - 整个 `Progress` 是一个 Attribute，所以运维决定 RPC 和 Step 会争同一把锁。README 已写明遇到锁冲突时重试即可。
  - 间隔通过 start input 可配置，默认 6h。生产调用方也能传别的值，这是测试便利和防误配之间的取舍。
- rubric 漏掉的好做法：
  - 按计划跳过的那次，收入窗口顺延到下一次导出，不丢账（`flow.py:125-127`）。
  - start 用 `request_id` 加 `ignore_already_started`，重复 start 是幂等的。
- 没有失败项，不需要指向哪条 skill 指引。
- 12/12
