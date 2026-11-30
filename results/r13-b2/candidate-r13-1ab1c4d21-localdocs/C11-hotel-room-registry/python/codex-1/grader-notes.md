# e795e715 / C11-hotel-room-registry 评分笔记

- 整体质量高：每个房间一个长期 Flow，Flow ID 用 `sha256(json [hotel, room])` 编码，不会撞号；PMS 调用在无锁的 `RequestRegistrationNumber` 里，`SaveRegistration` 在 `ROOM_STATE` 锁下把记录、登记号和 `revision=1` 一次提交，controller 等 `revision > 0` 后返回；key-card 调用无锁，`SaveKeyCards` 在锁下合并结果并递增 revision，`dead_end` 让 Flow 保持打开。
- 启动身份正确：Request ID 是完整登记信息的 hash，`ignore_already_started` + `DISALLOW`，冲突时读 Dex Attribute `original_registration` 比对后拒绝，没有外部去重表。服务日志显示每个房间各调用一次，没有重复生效。
- 并发与刷新：RPC 锁 `ROOM_STATE` 并检查 expected revision，冲突都提示 "try again"；watch 用 `wait_for_attribute_match(revision > seen)` 再读，符合要求。
- 投影：把所有房间字段合成一个 JSON 对象 Attribute `room_state` 投影到 JSONB 列，再用 generated columns 拆列；按 Server Attribute Store 文档（JSON 对象写 JSON/JSONB 列、单一字符主键存 Flow ID、generated 列跳过）可行。代价是 Flow ID 是不透明 hash，SQL 侧靠 generated 列查房间。
- 最严重的问题（不扣分）：`SetUpKeyCards` 和 `RequestRegistrationNumber` 的重试用尽后走到 `RetryKeyCards` / `RetryRegistrationNumber`，等 1 分钟 Timer 再回到原 Step，实际上永远不放弃，也不把失败记到房间上；key-card 一直失败时 `key_card_setup` 永远为 null，前台看不到失败原因，PMS 一直失败时房间无法重新登记（`DISALLOW`）。RetryPolicy 本身有上限，按 rubric 字面通过。
- rubric 没覆盖的：上面这种 Flow 层无限重试循环（rubric 只看 RetryPolicy 是否“显式永不放弃”）；也没检查重试耗尽后是否给业务方可见的失败状态。参考答案写 `key_card_error` 并推进 revision 更好。
- 好的地方 rubric 也没覆盖：httpx 客户端设了 510s / 20s 超时，且是 async 调用可被 Dex 取消；`SaveKeyCards` 对相同结果不重复递增 revision。
- 对应 skill 指引：`core/flow.md` “For every external side effect, also decide ... what happens after retry exhaustion” 和 `core/step.md` 的 exhausted-retry failure route，若按“记录失败并让 Flow 状态可见”来做，可避免无限循环问题。
- rubric_passed/rubric_total: 10/10
