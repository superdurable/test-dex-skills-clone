# a99f8a79 / C11-hotel-room-registry 评分说明

- 整体质量高：一个房间一个长期 `RoomFlow`，Flow ID `room-<hotel>-<room>`，hotel code 禁止 `-`，room number 允许 `-`，配合 `rowKey` 的“捕获到下一个字面量”规则拆分无歧义。
- 注册：`RegisterRoom` 不持锁调用 PMS（引用 `flowId:pms`），同一 commit 写入记录、`registration_number` 和 `revision=1`；controller 用 `waitForAttributeMatch(revision > 0)` 等待，符合 item 4 的同 commit 例外条款。
- 幂等注册：`requestId` 是全部字段 length-prefixed 的 SHA-256，配 `ignoreAlreadyStarted(true)` + `DISALLOW`，已按 SDK 1.45.2 源码确认：request ID 不匹配时仍抛 `FlowAlreadyStartedException`，被转换为拒绝。
- 钥匙卡：不持锁的 Step 调用慢 fake，`heartbeatTimeout`/`executeMethodTimeout` 15 分钟 > fake 默认 180s（上限 600s）；`Thread.sleep` 可被 Java Worker 的线程中断取消；随后短的加锁 Step 写结果并递增 revision。
- 并发：`editRoom` 锁 `revision` 且校验 expected revision，锁冲突映射为 RETRY（退出码 4）；watch 用 `greaterThan(last)`，`Duration.ZERO` 在 SDK 中表示无限等待。
- 最严重的 Dex 规则问题：无。
- 小问题（不计分）：`editRoom` 把 `registration_number`/`key_card_result` 原值再写一遍以刷新投影，`key_card_result` 为 null 时会删除该 Attribute（语义无害但多余）；workspace 遗留 `.verify/` 下大量 pid、数据库数据和 `dev.lock`（已在 `.gitignore`）。
- rubric 未覆盖：方案提供了 24h 投影重试配置和 `.verify` 下的真实端到端/重启验证日志（并发去重、编辑冲突、SQL 行、watch 修订序列均符合预期），这是加分项但 rubric 不评。
- 无失败项，因此没有需要对应 skill 指引的失败。

rubric_passed/rubric_total: 10/10
