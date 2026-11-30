# C11-hotel-room-registry / 563f47c2 评分笔记

- 整体质量高：一个房间一个长期 `RoomFlow`，Flow ID `room.<hotel>.<room>`，字符集校验排除了分隔符；所有改动经 `applyChange` RPC，持有 `revision` 锁并带可选 `expectedRevision`；`RegisterRoom` 不持锁调用 PMS（reference 用 `context.flowId`），并在同一 commit 写入记录和 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 提前返回；key-card Step 心跳和方法超时都是 20 分钟，传了 `cancellationSignal`，结果由后续加锁短 Step 写入，Flow 保持打开（`deadEnd`）。
- compile 和 visualize 都通过（只有 1 个 `start_input_unresolved` warning）。
- 最严重的 Dex 规则问题（第 6 项不通过）：`controller.ts:89` 用了 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`。skill 明确写了“Allow-if-previous-failed admits a new run after any abnormal close, even one that already saved its record”。一个已经保存了房间的 run 如果以 failed、canceled 或 terminated 关闭（例如 `RecordKeyCardResult` 用完 20 次重试，或运维 terminate），再次注册，即使细节不同，也会启动第二个 run，导致第二次 key-card 设置，而且不同细节不会被拒绝。
- 作者的动机是让 PMS 失败（`RegistrationFailed` 用 `forceFail`）后可以重新注册。更安全的设计是保持默认 policy，PMS 失败时记录错误并让 Flow 保持打开，或者让 PMS Step 一直重试。
- rubric 没覆盖到的优点：`expectedRevision` 能拒绝来自过期屏幕的编辑；key-card 失败有 `RecordKeyCardFailure` 路由，记录错误且 revision 递增；Flow ID 字符集校验严格；有 SQL 只读角色脚本。
- rubric 没覆盖到的小问题：`getRoom`、`change`、`watchRoom` 不校验传入的 hotel/room（只有注册时校验），不过拼出的 ID 不可能撞上已注册房间；`applyChange` 里用 `new Date()` 生成 `last_cleaned_at`，可以接受。
- TypeScript 把 `AbortSignal` 传给了 fake 服务，不需要另外的 client timeout 提示。
- 遵守 skill `dex-app-builder/SKILL.md` 的 ID reuse 事实，以及 `references/core/flow.md` 的“For replay of one logical start, use a stable Request ID, a rejecting policy, and ignore-already-started together”，就能避免第 6 项失败。

rubric_passed/rubric_total: 9/10
