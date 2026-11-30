# 85680f1a / C13-archive-digitization 评分说明

- 整体质量高：`BeginDigitization` 用 `go_to_many` 同时启动 OCR 与 color correction 两个分支，每个分支是「短 admission Step（持有本分支 progress 锁）→ 单箱 Execute Step」的循环，1 分钟暂停是 admission Step WaitFor 中的 durable `Timer`，stop 时 Channel 可提前唤醒。
- stop RPC（`request_stop`）同时持有两个分支的 progress 锁并写 `stop-requested`，admission Step 在同一把锁下检查，比 rubric 要求的边界更强；外部调用放在不持锁的后续 Step，符合 skill「Keep external calls out of Step methods that hold a lock an RPC takes」。
- 幂等 reference 由 `collection_id`、service、box number 哈希得到；Flow ID 是 `collection_id` 的 1:1 哈希，与 rubric 要求的「Flow ID + kind + box」等价。services 日志显示 3 次 `duplicate`、没有重复 applied。
- 时间预算：method/heartbeat timeout 23 分钟、重试有界，httpx 异步调用带 `asyncio.timeout`，可响应取消。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖（好）：provider 4xx 或重试耗尽时用 `on_execute_failure_proceed_to` 把单个分支标记为 `failed`，另一分支不受影响；controller 对 `RpcLockConflictError` 做有界退避重试，并处理已关闭的 run。
- rubric 未覆盖（小问题）：stop RPC 与 admission Step 共用锁，admission 执行的短窗口内 stop 会收到 lock conflict，靠 controller 重试解决，直接调 RPC 的调用方需自行处理；stop 的 request ID 每个 Flow 固定，属于有意设计。
- 失败项：无，因此没有需要对照的 skill 指导。

11/11
