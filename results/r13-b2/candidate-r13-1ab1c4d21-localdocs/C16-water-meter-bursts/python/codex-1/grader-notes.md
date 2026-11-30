# 9ae3e7cf / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow（`meter-<sha256(meter_id)>`），start Step `RecordConsumption` 直接处理 start 输入，之后由唯一的 Channel 消费者 `TakeReading`（`for_one`）按序取读数；`CheckForLeaks` 用 `force_complete_if_channels_empty` 回到 `TakeReading`，没有空闲时仍开着的 run。
- 两个服务调用都在 Execute（分成两个 Step，属于可接受的替代），consumption 的 reference 是 `meter_id:sequence`；服务日志 `applied_more_than_once` 为空，佐证没有重复效果。
- controller 先调 RPC，not running 时用 `ALLOW_IF_NOT_RUNNING` + 来自读数的 `request_id` + `ignore_already_started` 启动，竞争失败或 `FlowClosingError` 时重试 RPC，有 45 秒总超时，失败时返回 503 让网关重发。
- RPC 只读 start 时写入的 `first-sequence` 来跳过重发的 start 读数，然后发布；不写 Attribute。done-count Attribute 只由消费 Step 写，经 Client 读取。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的问题（不扣分）：leak check 的结果 `leak_suspected` 被丢弃，没有任何后续动作；服务返回永久性 4xx 时 Execute 重试 5 次后经 30 秒 Timer 无限循环，没有终止或告警路径；Flow ID 用 hash，运维按 meter ID 查 run 不直观；controller 的进程内 per-meter 锁只是优化，不是正确性前提。
- rubric 没覆盖的优点：Step 拆分成带 Timer 的服务故障重试路径；RPC 用稳定的 transactional `request_id`；状态读取前后比较 run_id/status 以得到一致快照。
- 没有失败项，因此无需指出哪条 skill 指引可避免失败；若补强，可按 skill 的外部调用失败处理指引区分可重试和永久错误。

8/8
