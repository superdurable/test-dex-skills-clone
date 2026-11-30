# C13 grader notes (11c8b8ea)

- 整体质量高：`StartDigitization` 用 `go_to_many` 启动 OCR、color 两条独立 lane 和一个 `FinishDigitization` 汇合 Step；每条 lane 是 "Admit Step（WaitFor 里 1 分钟 Timer + 停止 Channel，Execute 检查 `stop-requested`）-> Box Step（单箱服务调用）" 的循环；每 kind 只写自己的 `LaneProgress` Attribute。
- 停止边界比参考更强：admission Execute 与 stop RPC 共享 `STOP_REQUESTED` lock，提交后才开始下一箱；运行中的 box 从不被取消；两条 lane 都 `dead_end` 后 `FinishDigitization` 等 `LANE_FINISHED.for_n(2)` 再 `graceful_complete`。
- 时间预算正确：box Step heartbeat 21 分钟、method timeout 22 分钟（覆盖 20 分钟上限，余量偏小但合格），默认重试预算，async 调用可感知取消。
- 最严重的 Dex 规则问题：无硬伤。较弱处是服务幂等标识是隐式的：fake 只收 `(collection_id, box_number)`，没有显式由 Flow ID + kind + box 组成的 idempotency key；README 以 "stubs 是纯函数所以重试无重复效果" 作理由，回避了真实服务要按引用去重这一点。因 Flow ID 是 collection_id 的 1:1 hash 且用 `IdReusePolicy.DISALLOW`，kind 由不同服务区分，按 rubric 7 判通过。
- rubric 没覆盖的：两个 admission Step 锁同一个 Attribute，会有亚秒级互相等锁（不算业务上的等待）；controller 对 `RpcLockConflictError` 有有界重试，对已结束 run 的 stop 做了正确处理；start 用 `request_id` + `ignore_already_started` 做幂等启动；cooldown 期间收到 stop 会立即结束等待（可接受的替代）。
- 若遵循 `dex-app-builder/references/backend-implementation.md` "Keep external effects in Execute, with a stable idempotency identity"，应把 Flow ID、kind、box 显式组成引用传给服务。
- 没有 rubric 失败项，无需对应的 skill 指引。

rubric_passed/rubric_total: 11/11
