# 4add01fc (Python) grader notes

- 整体质量好：Flow ID = `meter-sha256(meter_id)`，`TakeReading` 是唯一 consumer，`HandleReading` Execute 内做两次调用、计数，并以 `force_complete_if_channels_empty` 回退到 `TakeReading`。RPC 只校验并 publish。
- Controller 是 start-first：`ALLOW_IF_NOT_RUNNING` + `ignore_already_started` + request_id `start:<seq>`，Flow ID 按 meter 区分，所以 request ID 作用域足够。publish 失败时同时处理 NotActive 和 Closing。
- 无 Dex 规则违规。
- rubric 未覆盖：`RetryReading` 直接 `go_to(HandleReading)`，没有 wait，形成无界重试循环。每轮内部有 Step retry backoff，但没有上限或人工介入（`patterns.md:573` "Bound the loop"）。持续故障时 run 永不关闭。README 承认需要运维介入。
- consumption fake 只返回 True，(meter_id, sequence) 作为 reference 写在 docstring 里。
- 失败项：无。

rubric_passed/rubric_total: 8/8
