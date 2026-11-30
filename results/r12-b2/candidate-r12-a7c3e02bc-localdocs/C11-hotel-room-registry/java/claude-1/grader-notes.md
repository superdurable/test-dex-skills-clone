# c479076f / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 Flow（`room~hotel~room`，标识符字符集排除 `~`）；首个 Step 不持锁调用 PMS 并在同一 commit 写入 `registrationNumber` 与 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 等记录保存后返回；慢的 key-card 调用不持锁、20 分钟 heartbeat，结果由短的加锁 Step 写入并递增 revision；RPC 持 revision 锁，冲突转为 "try again"，还带可选的 expectedRevision 过期检查。
- 最严重的 Dex 规则问题：`RoomController.java:60` 用 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`。房间 run 被 cancel、terminate 或 fail 后（即使记录已保存、SQL 行已存在），再次注册（无论细节是否相同）都会启动第二个 run，重复设置 key card，不同细节也不会被拒绝。rubric 第 6 项因此不通过。
- 遵循 `dex-app-builder/SKILL.md` 的 Facts（"Allow-if-previous-failed admits a new run after any abnormal close, even one that already saved its record"）和 `references/core/error-handling.md`（"use a reuse policy that rejects a new run even after the original closes"），改用默认或 `DISALLOW` 即可避免。
- rubric 未覆盖的问题：`sql/room_states.sql` 把 `last_cleaned_at` 定义为 `timestamptz`，而 Attribute 是 String，投影时可能类型不匹配（参考答案用 `TEXT`）。
- rubric 未覆盖的问题：`applyChange` 在 RPC 内用 `Instant.now()` 作为清扫时间，不是来自设备的业务事实；RPC 不重放，不算违规，但时间以服务端处理时刻为准。
- 阻塞的 Java 调用（PMS、key card）没有 client timeout（推荐项，不计分）；`ObtainRegistrationNumber` 的 20s method/heartbeat 足够覆盖几秒的 PMS 调用。
- visualize 的 `locked_method_external_call` 警告（`context.getRecoveryError()`）是误报；`start_input_unresolved` 是因为 `RoomRegistration` 放在单独文件，不影响行为。
- 优点：key-card 重试耗尽后转 `RecordKeyCardFailure` 记录错误并保持房间开放；Request ID 覆盖全部注册字段并用 `\u0000` 分隔。

rubric: 9/10
