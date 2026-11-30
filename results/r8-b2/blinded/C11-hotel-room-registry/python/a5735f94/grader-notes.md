# a5735f94 / C11-hotel-room-registry 评分笔记

- 整体质量高：一个房间一个长期 `RoomFlow`，Flow ID 有分隔符校验；PMS 调用放在不加锁的 `ObtainRegistrationNumber`，随后短的 `StoreRegistration` 在 `revision` 锁下保存号码并把 revision 0->1；控制器用 `revision >= 1` 等待，正好证明记录已保存。
- 去重做得对：request ID 为完整注册信息的哈希，加上 `ignore_already_started` 和 `DISALLOW`，详情不同时转成拒绝。所有写操作都在同一把 `revision` 锁下递增，前台用 `wait_for_attribute_match(revision > seen)` 刷新。
- 最严重的 Dex 规则问题：`SetUpKeyCards.execute`（room_flow.py:147-149）是同步 Python 里的阻塞调用，无法观察取消，却没有自己的客户端超时（services.py:20 的 stand-in 没有 timeout 参数）。Dex 结束这次 attempt 后，Worker slot 会一直被占用，旧 handler 也可能和重试同时运行。
- `ObtainRegistrationNumber` 的 PMS 调用同样没有客户端超时（30 秒心跳和方法超时能覆盖健康调用）。rubric 第 4 项不要求这一点，所以没有扣分。
- rubric 没覆盖的优点：`expected_revision` 能拒绝基于旧界面的编辑；`StoreKeyCardResult` 把成功或失败都写成文本，房间保持打开。
- rubric 没覆盖的缺点：stand-in 本身没有失败路径；key-card 重试用尽后 Flow 会失败而不是记录错误（rubric 明确不要求）。
- 第 5 项失败可以按 skill 避免：dex-app-builder/SKILL.md:280 和 references/core/step.md:157 要求“give a call that cannot observe cancellation its own timeout, such as a synchronous Python call”。照做的话，可以给 stand-in 加 timeout 参数并按 attempt deadline 设置，或者改用 async execute 观察取消。

rubric_passed/rubric_total: 9/10
