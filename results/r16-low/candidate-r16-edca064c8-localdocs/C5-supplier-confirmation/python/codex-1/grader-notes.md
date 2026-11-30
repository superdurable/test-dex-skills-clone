# C5 c03434fc 评分备注

- 整体：结构完整（单 Flow `PurchaseOrderFlow`、controller、真实调用 fulfilment 服务），compile 和 `dexcli visualize` 都通过（2 个 `lock_requirement_not_declared` warning）。RPC `submit_action` 在 `ORDER.lock()` 下检查并记录结果，和 `AwaitAnswer` Execute 共用锁，可以防住竞态；buyer cancel 通过 Channel 唤醒 `any_of`，不用 stop_flow。
- 最严重的 Dex 规则问题：Timer 判断依赖时钟。`AwaitAnswer.wait_for`（flow.py:102-106）每一轮都用 Worker 的 `time_ns()` 重新计算 Timer；`execute`（flow.py:113-125）用 `now >= deadline_ns` 和 `now >= tie_ends_ns` 判断过期和 decline 生效，从不读 `context.has_timer_fired()` 或 Channel 结果。deadline 本身用 controller 本机时钟 `time_ns()` 打戳（controller.py:55），不是 Dex 打戳的时间（如 `context.flow_started_at`）。结果：item 2、12 不通过。
- 按 skill 做本可避免：python/primitives.md 写了在 execute 用 `context.has_timer_fired()` 判断 Timer 是否胜出，基于时间的值用 `context.flow_started_at`，不用 `datetime.now()`；core/patterns/control-structures.md 的 reply window 模式只在 RPC 里比较时间（hard cutoff），Execute 按 Timer 或 Channel 胜者路由。
- rubric 没覆盖的问题：用“同一 UTC 秒”定义“同时”，decline 要等到这一秒结束才生效（flow.py:37-38），窗口长度在 0 到 1 秒之间，取决于 decline 落在这一秒的什么位置，这是任意的业务定义；Channel 只传 `bool`，note 存在 Attribute 里；`pending-decline` 没声明 lock requirement（visualize 有 warning）。
- rubric 没覆盖的问题（续）：结果另外写一份到 SQLite archive（`ArchiveOutcome`），可以在 Dex 保留期之后继续读，算加分；但 controller 的 `start` 和 `status` 优先读 archive，和 Dex 中的状态之间多了一层一致性维护。
- rubric 没覆盖的问题（续）：fulfilment 调用前先查 archive 里有没有 receipt，并发送 `Idempotency-Key`；README 如实写明服务契约没规定幂等，崩溃时有重复的可能。服务日志里每个 PO 只 applied 一次，`applied_more_than_once` 为空。
- item 4 判为通过：确认优先级没有丢，而且所有回复都在同一把锁下串行处理；它是比定义 (a) 更宽的变体（同一秒内可以先 decline 后 confirm），不是“窗口接受多个答案却丢掉确认优先”的那种失败。
- 11/13
