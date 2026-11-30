# C11 d397c697 评分笔记

- 整体质量较高：每个房间一个 `RoomFlow`；PMS 调用放在不加锁的 `RequestRegistrationNumber`，加锁的 `RecordRegistration` 在同一次 commit 里写入记录、`registrationNumber` 和 `revision`；key-card 调用不加锁，结果由加锁的 Step 写入；Attribute Store 投影在 start 时选定；用 revision watermark 加 `waitForAttributeMatch` 刷新屏幕。compile 和 visualize 都通过（visualize 有一条 `start_input_unresolved` warning）。
- 最严重的 Dex 规则问题（item 6）：`controller.ts:57` 用 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`。房间记录已保存后，如果 run 被 StopFlow 取消或终止，或某个没有 failure route 的 Step 失败，再用不同信息注册会启动第二个 run：PMS 和 key-card 再跑一次，记录被覆盖，没有被拒绝。起因是 `AbandonRegistration` 用 `forceFail` 结束 Flow（`room-flow.ts:81,126`），迫使选这个 policy。遵守 skill `core/error-handling.md`「Start identity and duplicate starts」（要 attach 时，policy 必须在原 run 关闭后也拒绝新 run）以及 `core/flow.md` 的 ID reuse 表，就能避免。
- item 1：`roomFlowId`（`domain.ts:71`）直接拼接字符串，只有注册路径做了校验；`changeRoom`、各个命名动作、`getRoom`、`watchRoom` 把未校验的文本直接传进去，所以 `changeRoom("A-B","C")` 会改到房间 A/B-C。在 `roomFlowId` 内部校验（reference 的做法）就能避免。
- item 7 通过，但有偏差：controller 遇到 `RpcLockConflictError` 会先自动重发两次，再告诉用户 try again。这不算吞掉冲突，但和 prompt 说的「告诉用户重试」不完全一致。
- item 4 等待的是 `revision > 0`，它和 registration number 在同一次 commit 写入，符合 rubric；注册只返回 registration number，没有返回完整记录，不扣分。
- rubric 漏掉的点：`RequestRegistrationNumber` 重试耗尽后 Flow 失败，controller 换一个 Request ID 重开（`registerRequestId` 带上 `failedRunId`），这个重开设计合理，但和 item 6 的 policy 问题是同一个来源；`HoldRoomOpen` 等的 `retireRoom` Channel 没有任何 RPC 发布，等于永不触发的等待（可以接受）。
- TS 把 `cancellationSignal` 传给了服务调用，不需要额外的 client timeout 备注。

8/10
