# C11 run 92c9dfcd 评分笔记

- 整体质量高：每个房间一个长期运行的 `RoomFlow`；PMS 调用放在首个 Step 的 Execute 里，reference 用 Flow ID；`RecordRegistrationNumber` 在 `version` lock 下做短提交；key-card Step 不持锁，heartbeat 和 method timeout 都是 30 分钟，retry 次数和总时长都显式设置；失败分支 `RecordKeyCardFailure` 记录结果后房间保持打开。
- start identity 正确：Request ID 是完整注册信息的 sha256，配合 `ignoreAlreadyStarted` 和 `DISALLOW`；`FlowAlreadyStartedError` 转成 refused。`watchRoom` 用 `version > shown` 的 `waitForAttributeMatch`。
- 第 4 项的实现方式与 reference 不同：房间记录作为 initial Attributes 随 StartFlow 一起提交，注册号由第二个 Step 写入，controller 等的是 `registrationNumber notEqualTo("")`。SDK 1.45.16 的 `attribute-match.d.ts` 写明 missing Attribute 不 match，所以等到返回时记录和注册号一定都已保存，判定通过。
- 没有严重的 Dex 规则违规。小问题：
  - `room-flow.ts:38-39` 的注释说 Attribute 名是 snake_case，实际是 camelCase，靠 `columnNaming: snake_case` 映射，注释有误导。
  - `HoldRoom` 等的 `retireRoom` Channel 没有任何 RPC 会 publish，实际是死等，只起到保持 Flow 打开的作用；skill 的 `deadEnd()` 更简洁。
  - Start input 用了 `(typeof ROOM_STATUSES)[number]`，触发 visualize 警告 `start_input_unresolved`；写成显式的 string union 就能避免。
  - controller 遇到 lock conflict 会自动重试最多 6 次。因为有 expectedVersion 检查，不会静默丢掉修改，但比 prompt 要求的直接提示 try again 多走了一步。
  - `changeRoom` 读 wall clock 来写 `lastCleanedAt`。skill 允许读时间来记录时间戳，但 prompt 说的是上次打扫的业务时间，由设备传入更准确。
- rubric 没覆盖到的好的地方：expectedVersion 能拒绝基于旧画面的修改；key-card 的长调用不持锁，所以 front-desk 改房间时不会撞锁；PMS 的 Step 有自己的 method timeout。
- rubric 没覆盖到的风险：`RecordKeyCardResult` 的 version bump 会让 key-card 完成前打开的编辑画面被判为 stale，需要用户重试（符合 prompt，但体验上会多一次重试）。
- 本次没有失败项，不需要对应的 skill 指引。
- 10/10
