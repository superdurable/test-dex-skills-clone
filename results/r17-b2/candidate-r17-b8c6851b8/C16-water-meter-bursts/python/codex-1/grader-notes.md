# dd56a675 / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow ID（`flow_id_for` 用 sha256），`READINGS` 只有 `TakeReading` 一个消费者（`for_one`），两个服务调用都在 Execute（`AddConsumption` -> `CheckForLeaks`），收尾用 `force_complete_if_channels_empty` 并回到 `TakeReading`。
- 接收路径按 skill 的 start-first 形态：`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `request_id` + `ignore_already_started=True`，`FlowAlreadyStartedError` 时调用 RPC，not-found/closing 时退避重试，不吞错误；与 rubric 写的 RPC-first 保证相同。
- consumption 的 reference 是 `meter_id:sequence`，services 日志里没有重复 apply 或多个 reference；done count `completed-readings` 由 Step 写、Client `get_attributes` 读。
- 最明显的 Dex 规则偏差（轻微，不影响正确性）：RPC 额外维护 `admitted-sequences` AttributeMap 当作接收回执，并对 `meter-id` 加锁，controller 每条 reading 先读一次它。skill 的 Root Flow admission 说"Store request fingerprints only when they are real fields of the owning domain record"，而 consumption reference 已经让重发无害，这层回执不增加保证，只增加每条 reading 的请求数（get_attributes + 失败的 start + RPC），3M meter 规模下有成本。
- rubric 未覆盖的点：Flow ID 用哈希，运维在 Dex Web 里按 meter ID 找 run 不直观；controller 用进程内 per-meter `asyncio.Lock` 保证单实例内的到达顺序，README 写明了只支持单入口实例；服务失败用 Timer 退避后重试，run 会一直开着，这是合理取舍。
- leak check 结果被丢弃，prompt 没有要求处理疑似漏水，不扣分。
- 如果遵循 skill 的 Root Flow admission（"an extra admission store ... adds no guarantee"），就能省掉 `ADMITTED` 回执和预读。

8/8
