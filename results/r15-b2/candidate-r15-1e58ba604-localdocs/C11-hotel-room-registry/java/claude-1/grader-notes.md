# 6f68ed3e / C11-hotel-room-registry 评分备注

- 总体质量高：一个房间一个长期 `RoomFlow`，PMS 调用放在不加锁的 `RequestRegistrationNumber`，短的 `SaveRoomRecord` 在 `revision` 锁下同一 commit 写注册号、记录和 `revision=1`；controller 用 `waitForAttributeMatch(revision >= 1)` 早返回，这个 Attribute 与注册号同 commit 写入，符合第 4 项的替代条件。
- 钥匙卡 Step 设置 method timeout 9m、heartbeat timeout 10m、3 次重试/40m，并给 HTTP 调用 8m30s 的 client timeout；结果在单独的加锁短 Step 写回，失败走 `SaveKeyCardFailure`，Flow 用 `deadEnd` 保持打开。services 日志里两个服务各调用一次，没有重复生效。
- 最严重的问题（第 2 项失败）：start 只在设置了环境变量 `ATTRIBUTE_STORE_NAME` 时才选择 Attribute Store（RoomController.java:146-152），run.sh 只在注释里提到它、并没有设置。默认部署下 start 不选 store，房间永远不会投影到 `room_states`；而且 sync 不回填，之后补上配置也不会补上已登记的房间。
- 小问题：`InterruptedException` 被转成 `StepDecision.deadEnd()`（RoomFlow.java:153-155, 219-221），更稳妥的是重新抛出让 Dex 按失败重试。
- `changeRoom` 用 `Instant.now()` 记录 last cleaned（RoomFlow.java:112），用的是服务端时钟，不是设备给的业务时间；参考答案让设备传 `cleanedAt`，rubric 不计分。
- `visualize` 的两条 `locked_method_external_call` 是把 record accessor 当成外部调用的误报；`start_input_unresolved` 来自 `RoomRegistration` 放在单独文件，参考答案把 start input 类型嵌套进 Flow 文件来避免。
- rubric 未覆盖的好设计：可选的 `expectedRevision` 拒绝旧屏幕的修改；`get` 在 `revision == 0` 时返回未就绪。
- 可避免失败的 skill 指引：`references/core/flow.md:190`（"Attribute Store sync requires the Flow to name its stores at start"）和 SKILL.md:311（sync 不回填新 store）。照这两条在 start options 里固定写上 store 名，就能避免第 2 项失败。

9/10
