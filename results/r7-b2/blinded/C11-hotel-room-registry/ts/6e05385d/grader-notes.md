# C11 6e05385d 评分笔记

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 `base64url(JSON.stringify([hotelCode, roomNumber]))`，编码无歧义；登记先在 `ObtainRegistration` 的 Execute 里用 `${flowId}:registration` 调 PMS，`SaveRegistration` 同一次提交写 `room`（含 registrationNumber）和 `revision=1`，controller 用 `waitForAttributeMatch(revision > 0)` 提前返回。
- 去重用 sha256 Request ID + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW`，不同细节的 `FlowAlreadyStartedError` 转成拒绝；RPC 加 `room.lock()` 并有 expectedRevision 检查，锁冲突返回 conflict。
- key-card Step 设了 600s method / 610s heartbeat timeout 和明确的重试预算，结果在单独的加锁 Step 里写入并递增 revision；`KeepRoomOpen` 等一个永不发送的 Channel，保持 Flow 打开。
- 没有发现违反 Dex 规则的问题。较弱的地方（rubric 没有覆盖）：
  - 投影只有一个 JSON Attribute `room`，表里是 `flow_id` + `room jsonb`，分析师要写 `room->>'status'`，而且 key 列是 base64 编码的 Flow ID，没有可读的 hotel_code/room_number 列；用逐字段 Attribute 加 `rowKey`（attribute.md "Row keys, column names"）对 SQL 用户更友好。按 server 类型约定这个设计有效，所以第 2 项判通过。
  - `revision` 用 `doubleCodec` 不是 `int64Codec`；`AttributeMatch.greaterThan` 支持有限数值，功能正确，但不符合 typescript/patterns.md 惯用的整数 revision 写法。
  - Flow ID 长度没有上限检查；key-card 重试耗尽后没有失败路径（rubric 不要求）。
  - 额外提供 `republishRoom` RPC，用于在投影丢写后从 Flow 重新同步，符合 attribute.md "Make important projections reconcilable"，是加分项。
- 没有失败项，所以不需要指出对应的 skill 指引。

10/10
