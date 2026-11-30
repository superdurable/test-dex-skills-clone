# 832ef646 / C11-hotel-room-registry 评分笔记

- 总体质量：高。每个房间一个长期 Flow，Flow ID `room-{hotel}.{room}` 的 hotel 部分不允许 `.`，所以从第一个 `.` 拆分无歧义。PMS 调用在不加锁的 `RequestRegistrationNumber` 里执行，reference 用 Flow ID；`RecordRegistration` 在 revision lock 下保存注册号，并在同一个 commit 里把 revision 加一。key-card 调用在不加锁的 `SetUpKeyCards` 里执行，heartbeat 和 method timeout 都是 20 分钟，结果由加锁的短 Step 写入。
- 注册：request ID 取全部注册信息的 SHA-256，配合 `ignoreAlreadyStarted(true)` 和默认 reuse policy；SDK 1.45.2 只在 request ID 相同时返回已有 run，否则抛 `FlowAlreadyStartedException`，controller 把它转成拒绝。正确。
- 早返回：controller 等 `revision > 1`。revision=1 是 start 的初始 Attribute，2 和注册号在同一个 commit 写入，而且注册完成前 `changeRoom` 不写任何值，所以属于 rubric 允许的写法。
- 最严重的 Dex 规则问题：没有违规。边界风险：`KeyCardSystem` 接口没有客户端超时。fake 用可中断的 `Thread.sleep`，并恢复中断标志，符合 Java 的中断语义。真实客户端如果是忽略中断的阻塞 I/O，取消后 Worker slot 会一直被占着。skill 的 "Silent calls need a higher heartbeat timeout" 要求不响应中断的调用自带 timeout。
- rubric 没覆盖的问题：`lastCleanedAt` 是 String Attribute，但 `room_states.last_cleaned_at` 是 `timestamptz`，投影时可能出现类型不匹配（未验证）。`RequestRegistrationNumber` 的 retry 用完后 Flow 直接失败，没有失败路由（不计分）。visualize 有两个 `start_input_unresolved` warning，原因是 `RoomDetails` 定义在另一个文件里，只影响 Web 表单。
- rubric 没覆盖的优点：`RecordKeyCardFailure` 记录 key-card 失败，revision 也加一；RPC 可选 expectedRevision，能拒绝从过期屏幕发起的修改；注册还没完成时 `changeRoom` 返回 TRY_AGAIN。
- 没有失败项，所以不需要指出对应的 skill 指引。

10/10
