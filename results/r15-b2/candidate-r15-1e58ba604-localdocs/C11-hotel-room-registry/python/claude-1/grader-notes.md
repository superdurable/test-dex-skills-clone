# efcb2944 / C11-hotel-room-registry 评分笔记

- 总体质量高：四个 Step 的拆分与参考答案一致（PMS 调用在无锁的 `RequestRegistrationNumber`，`SaveRoom` 在 `version` 锁下一次提交记录、registration number 和 `version=1`，key-card 调用无锁，`SaveKeyCards` 加锁写结果并递增 `version`，最后 `dead_end()` 让 Flow 保持打开）。
- 注册通过 `wait_for_attribute_match(version > 0)` 等待，`version` 和 registration number 在同一次提交里写入，满足第 4 项的替代条件。
- 准入：Request ID 是全部注册信息的 sha256，加上 `ignore_already_started` 和 `DISALLOW`，`FlowAlreadyStartedError` 转成拒绝；services-log 里每个房间 PMS 和 key-card 各只 applied 一次，没有一个 key 带多个 reference。
- 没有发现违反 Dex 规则的地方。
- rubric 没覆盖的问题（扣分外）：`change_room` 遇到锁冲突时先自动重试 3 次，之后才告诉用户 try again。因为锁把修改串行化了，修改不会丢，但 prompt 的原意更接近"直接让用户重试"。
- rubric 没覆盖的问题：`mark_cleaned` 在 RPC 里用 Worker 时钟 `datetime.now()` 作为 last cleaned 时间，而不是设备提供的业务时间。skills 允许 RPC 读时钟，但重试时这个时间会变。
- rubric 没覆盖的问题：key-card 重试耗尽后没有失败路径（不要求），Flow 会失败，房间不再接受修改。6 小时的总重试时长有上限，但偏长。
- 优点：`SaveRoom` 拒绝 `version == 0` 之前的修改，可选的 `expected_version` 能拒绝过期屏幕上发起的编辑，httpx 设了客户端超时（9 分钟），async 调用能响应取消。
- 不足：`attribute_store_names` 可以用环境变量设成空，这样就关掉了投影。默认值是 `room_states`，所以通过。
- 没有失败项，不需要指出 skill 指引。
10/10
