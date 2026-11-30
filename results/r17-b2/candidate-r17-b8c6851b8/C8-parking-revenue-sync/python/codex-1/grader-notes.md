# 63d3759d grader notes (C8-parking-revenue-sync)

- 整体质量高：一个 `ParkingSyncAgreement` Flow，状态集中在单个加锁的 `STATE` Attribute；调度用锚定的 Timer（`next_due = due + 6h`）+ `go_to_many(ReadTakings, ScheduleExport)`，导出耗时不会推迟后面的节奏。
- 设计与 reference 不同：没有 Channel/ChannelMap，也没有 operator-wait Step。run-now/skip 和 retry/skip-failed 都是短的加锁 RPC，在同一次 commit 里改状态，并通过 `RPCResult.next_steps` + `with_canceling_steps(ScheduleExport)` 调度 Step。SDK 1.45.18 `flow.py` 写明 movements 与 RPC 写入原子提交，skills `core/step.md` 写明 DeadEnd 后 Flow 不关闭、可由 RPC 继续推进，符合 Must "Serialize concurrent read-modify-write RPCs"。按评分规则 2，item 3/7/8 以等价机制判过。
- 精确一次：reference = sha256(flow_id) + export number，金额在 `ReadTakings` 里取一次后随 Step input 传给 `BookTakings`；services-summary 没有重复 apply，也没有一个业务键用了多个 reference。
- 时间预算正确：method/heartbeat timeout 各 2h0m30s，retry total duration 7h，能容下 3 次慢尝试；httpx 异步调用可取消，client timeout 2h+5s。
- 最严重的 Dex 规则问题：没有违反 Must 的地方。较弱的一点：导出次数是否为正只在 CLI `positive_int` 里检查，Flow 本身不校验。其他客户端以 `total=0` 启动时，run 会一直空闲、永不完成。skills Cron schedule 模式要求在 Flow 内校验（`ValidateSchedule ... else forceFail`），照做就能避免。
- 小风险：单个 Attribute 存全部失败记录和计数，所有写入方共用一把锁；360 次规模可以接受，但 RPC 会和短的记账 Step 抢锁（lock_wait 用默认值）。
- rubric 没覆盖到的优点：`recovery_round` 防止过时的决定误作用于同一导出的下一次失败；Worker 停机后锚定节奏会补跑；`ReadTakings` 失败也会走人工恢复。
- rubric 没覆盖到的问题：item 1 的"校验"没有规定在 Flow 内还是 controller 内，本 run 只在 controller 校验也判过了。
- 结果：12/12
