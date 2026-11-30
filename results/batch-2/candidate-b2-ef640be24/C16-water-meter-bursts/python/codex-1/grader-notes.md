# e64902f6 (Python) 评分笔记

- 整体正确且精简：start 读数直接进入 `AddConsumption`，`TakeReading` 唯一消费，`CheckLeak` 用 `force_complete_if_channels_empty` 原子关闭。
- Controller 先 start 后 publish，与 07ee40ac 的做法相同，同样判为等价替代：`ignore_already_started` 只在 request_id 相同时生效，AlreadyStarted 后 RPC，NotActive/Closing 时重试 start，最多 20 轮。代价是一次 burst 中每个读数多一次往返。skills 里 `patterns.md` 的「Drain an external Channel」（RPC 优先）和 `error-handling.md` 的「Start first」有张力。
- 服务 stub 只传 `Reading`，没有显式 reference 字符串，只有注释说明真实服务要按 (meter_id, sequence) 去重。判为通过，但不如显式传 reference 清楚。
- Attribute 名 `done` 偏泛，Flow 类型名 `MeterReadings` 可以更准确。没有违反 Dex 规则的地方。
- 失败项：无。
- 8/8
