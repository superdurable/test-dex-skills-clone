# 84671fcd / C11-hotel-room-registry 评分笔记

- 总体质量高：每个房间一个长期 `RoomFlow`，Flow ID `room~<hotel>~<room>` 配合字符校验；首 Step 用 Flow ID 作为 PMS 幂等 reference，号码经持久 Step input 交给 `SaveRegistrationNumber` 与 `revision` 同一提交写入，key-card Step 有 30 分钟 heartbeat/method timeout 和显式 retry；编译和 `dexcli visualize` 都通过（2 个 warning）。
- 最严重的 Dex 规则问题（第 6 项失分）：`src/controller.ts:74` 的 `requestId` 只按房间派生（`register:${flowId}`），不含完整登记信息，且没有显式 `idReusePolicy`；不同登记信息会 attach 到已有 run，再靠启动后读 `registered_details` 比对来拒绝（`controller.ts:89-92`）。行为上 `DEFAULT`=`DISALLOW`，不会起第二个 run、key cards 也只设置一次，但违反 skill 的 start identity 规则（Request ID 不得复用于不同请求、必须显式 reuse policy、成功启动后不应重读来验证）。
- rubric 未覆盖的不足：start 与 `waitForAttributeMatch` 之间插入了一次读（违反「Add no read between the start and the wait」）；只有 `registerRoom` 校验标识符（不影响第 1 项，未校验输入拼出的 ID 段数不对，永远对不上已登记的 Flow）；`ObtainRegistrationNumber` 用默认 retry，PMS 长时间失败时注册调用 30s 后只能返回 `TryAgainError`；key-card retry 耗尽后 Flow 失败关闭，房间不再可改（rubric 明确不要求）。
- rubric 未覆盖的优点：RPC 同时用 `revision` 锁和 `expectedRevision` CAS，锁冲突和 stale 都映射为 try again；`registered_details` 不可变，重复登记比对的是登记时信息而非当前状态；所有写状态的 Step 和 RPC 都在同一 `revision` 锁下递增 `revision`；`waitForAttributeMatch(notEqualTo(""))` 正确利用了「Missing Attributes never match」。
- 可避免失败的 skill 指引：`dex-app-builder/references/typescript/error-handling.md` 的 StartFlow 示例（`IdReusePolicy.DISALLOW` 加按请求派生的 `requestId`）；`references/core/error-handling.md`「Derive the start Request ID from the complete logical start request… Never reuse it for a different request」；`references/core/patterns.md:64-65`「The same Flow ID with a different Request ID is a conflict」；`SKILL.md`「Complete start identity」。

rubric_passed/rubric_total: 9/10
