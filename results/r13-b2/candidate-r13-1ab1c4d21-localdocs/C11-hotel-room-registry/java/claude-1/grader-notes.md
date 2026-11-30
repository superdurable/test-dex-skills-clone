# C11 ff612067 评分笔记

- 整体质量高：每个房间一个长寿 `RoomFlow`，Flow ID `room~{hotel}~{room}` 且 controller 校验字符集排除了 `~`；PMS 调用放在无锁的 `RegisterWithPms` Execute 里，与 `revision=1` 同一 commit 写入；key-card 调用在无锁 Step 中进行，结果由带 revision 锁的短 Step 写回；controller 用 `waitForAttributeMatch(revision > 0)` 提前返回，watch 用 revision 水位。services log 显示每个房间每个 endpoint 只 applied 一次，reference 稳定。
- 没有严重的 Dex 规则违反。
- 正确性 bug（rubric 未覆盖，可选功能）：`RoomFlow.java:192` 用 `c.expectedRevision() != current` 比较两个 boxed `Long`，revision 超过 127 后即使相等也判为 STALE，带 `expectedRevision` 的修改会被永远拒绝（用户被告知重试，不会静默丢失，但无法成功）。应改用 `.equals` 或拆箱比较。
- 风险：`Main.java:150-159` 在服务端没有配置 `room_states` Attribute Store 时退回到不投影的 start，只打 WARNING。生产误配置时房间会永久不进入 SQL 表（store 选择在 start 时固定）。rubric 只要求 start 选择 store，因此未扣分。
- 风险：`schema.sql` 中 `last_cleaned_at` 是 `timestamptz`，但 Attribute 是 `String`；reference 指出字符串 Attribute 应映射到 `TEXT` 列，类型不匹配可能导致投影写入失败（未实测，PostgreSQL 未提供）。
- `RegisterWithPms`/`SetupKeyCards` 在 `InterruptedException` 时返回 `deadEnd()` 而不是重新抛出；SDK 在 cancelTask 时先记录取消状态再 interrupt，结果大概率被丢弃，但写法上仍有让房间停在 REGISTERING/PENDING 的隐患，rethrow 更稳妥。
- `changeRoom` 和注册 Step 用 `Instant.now()` 作为 last cleaned 时间，而不是设备提供的业务时间；reference 由设备传入 `cleanedAt`，不计分。
- controller 对 lock conflict 自动重试 4 次后才报 "try again"，prompt 要求告知重试；lock 串行化下不丢失修改，可接受。注释称 UNAVAILABLE 重试有 "same request ID"，但 `invokeRPC` 没有传 Request ID，注释不准确（值是绝对值 patch，重复基本幂等）。
- Java 阻塞 I/O：Services 设置了 HTTP client timeout（PMS 30s、key-card 9m），符合推荐。
- 若遵循 skill 的 Attribute Store 列类型说明（字符串映射到字符列）与 Java boxed 比较常识，可避免上面两处问题。
- rubric_passed/rubric_total: 10/10
