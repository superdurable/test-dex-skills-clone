# C11 0f673c04 评分说明

- 总体质量高：每个房间一个长期 `RoomFlow`，PMS 调用放在无锁的 `AskPmsForRegistrationNumber`，随后由持 `revision` 锁的短 Step `SaveRoomRecord` 在同一 commit 写入登记号和 `revision=1`，控制器用 `waitForAttributeMatch(revision>=1)` 提前返回；钥匙卡 Step 无锁、20 分钟 heartbeat/method timeout，结果由加锁的 `SaveKeyCardResult` 写入并 `deadEnd()` 保持 Flow 打开，失败路由 `SaveKeyCardFailure` 也推进 revision。
- 最严重的 Dex 规则问题：`RoomController.java:59` 用了 `IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED`。房间 Flow 被 cancel/terminate 或失败后（记录已保存、SQL 行仍在），用不同详情重新登记会启动第二个 run（第二次钥匙卡设置、不同详情不被拒绝）；而相同详情因 Request ID 匹配最新 run 会直接返回失败的 run，所以"失败后可重登"的意图本身也达不到。
- Flow ID 用 `-` 拼接，但 `RoomDetails` 禁止 hotel code 含 `-`（room number 可含），与 server-zd rowKey 首个匹配切分一致，两房间不会共用 Flow；不过 `changeRoom`/`readRoom` 对传入的原始字符串不做校验，属小缺口，rubric 未覆盖。
- 额外的好设计（rubric 未要求）：RPC 带 expectedRevision 校验，能拒绝来自旧屏幕的编辑；未确认的调用重试是安全的（revision 已推进则 STALE）。
- `visualize` 的两条 `locked_method_external_call` 警告是误报（`getRecoveryError().getErrorType()` 和枚举 `name()`）；`start_input_unresolved` 是因为 `RoomDetails` 放在单独文件，参考实现把输入类型嵌套在 Flow 文件里避免了它。
- 钥匙卡调用是阻塞的 Java 调用，没有 client timeout（推荐、不计分）；只能靠 20 分钟 method/heartbeat timeout 界定一次 attempt。
- `revision` 也投影到了 SQL，属可接受选项。
- 可避免失败的 skill 指引：`dex-app-builder/references/core/error-handling.md` "Start identity and duplicate starts"（attach 重试要用即使原 run 关闭后也拒绝新 run 的 reuse policy）和 `core/flow.md` "ID reuse policy"（默认/DISALLOW 拒绝任何已存在 run；只为业务确需重开的关闭状态放开）。
- rubric_passed/rubric_total: 9/10
