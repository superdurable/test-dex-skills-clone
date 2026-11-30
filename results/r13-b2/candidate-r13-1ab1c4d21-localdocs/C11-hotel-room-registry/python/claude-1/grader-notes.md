# 4ef68232 C11-hotel-room-registry 评分笔记

- 整体：Flow 主体设计正确。PMS 调用放在无锁的 `RequestRegistrationNumber`，由持 `version` 锁的短 Step `RecordRegistration` 保存；key-card 调用不持锁，heartbeat/method timeout 都是 10 分钟，retry 24h 有界；用 `version` 水位线配合 `greater_than` 刷新屏幕。services log 显示 PMS 和 key-card 各只 applied 一次。
- compile fail 是打包问题：`pyproject.toml` 没写 build-system 或包列表，`uv pip install -e .` 报 setuptools flat-layout 发现多个顶层包（`db`、`hotel`）。我在 scratchpad 副本里用 SDK 1.45.17 导入成功，Step 选项也能构造。visualize 因此 skipped。
- 最严重的问题（第 1 项 fail）：`room_flow_id` 直接拼接未经校验的文本。只有注册时校验了 hotel_code，room_number 允许含 '-'。`change`/`show` 路径不做校验，所以对 hotel `A-B` room `C` 的修改会写进 hotel `A` room `B-C` 的 Flow。
- 第 2 项 fail：`service.py:121-125` 在 start 报错时匹配错误文本里的 "store"，然后不带 Attribute Store 重新 start。`ROOM_ATTRIBUTE_STORE=none` 也会这样做。这样启动的房间永远不会投影到 `room_states`，而且失败是静默的。这违反了 skill 两条规则：不要解析错误文本，不要吞掉配置错误。
- 第 6 项用的是替代机制：DISALLOW，不带 Request ID，收到 AlreadyStarted 后读初始 Attribute `registered_details` 做比较。skill 的 AlreadyStarted 分支允许这样读取。本地往返测试确认它能解码回 `RoomDetails`，判为通过。
- rubric 漏掉的问题：record 保存前（version 0）`change_room` 用 expected_version=0 就能改房间，参考答案会拒绝；key-card 重试耗尽后 Flow 会失败，没有记录错误；`last_cleaned_at` 用 RPC 的时钟读数，skill 允许这样做。
- 好的地方：使用异步 httpx，支持取消，也设了客户端超时；reference 都从 Flow ID 派生；锁冲突时报告 try again。
- 怎样避免这些失败：按 skill 的 Flow ID 派生规则把字段校验放进 `room_flow_id`，或者用无歧义编码，可以避免第 1 项。按 error-handling 的规则，store 配置错误直接暴露，不降级，可以避免第 2 项。

8/10
