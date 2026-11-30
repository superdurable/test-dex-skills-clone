# C11 run 83b48f07 评分笔记

- 整体质量：高。Java 方案结构紧凑：每个房间一个长期 `RoomFlow`，Flow ID 用 base64url 编码 hotel/room 再以 `.` 连接，无歧义；首个 Step `RegisterRoom` 在 Execute 中用 Flow ID 作为幂等引用调用 PMS，同一次 commit 写入 `room` 与 `revision=1`，controller 用 `waitForAttributeMatch(revision > 0)` 提前返回。
- 注册去重：Request ID 是全部注册字段的 SHA-256（长度前缀），配合 `ignoreAlreadyStarted(true)` 与 `IdReusePolicy.DISALLOW`，不同细节抛 `FlowAlreadyStartedException` 后转为拒绝，符合 SDK 文档语义。
- 并发与刷新：`changeRoom` 持有 `revision` 锁并带 expected-revision 检查；`RpcLockConflictException` 转为 "try again"；key-card 结果由单独的 `RecordKeyCards` Step 在同一把锁下写入并推进 revision。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的弱点：`room_states` 只投影一个 JSONB 快照列 `room` 加 `revision`，分析师需要用 JSON 操作符查询，字段没有独立列和类型；skill 的 Attribute Store 章节建议先确定每个 Attribute 到列的映射（以及 `rowKey`），按字段拆分 Attribute 会更利于 SQL 分析。
- rubric 没覆盖的弱点：`room` 快照内重复存了 revision；key-card 重试耗尽后 Flow 会失败而不是记录错误（rubric 不要求）。
- rubric 没覆盖的优点：README 写清了投影丢写需对账、请求超时即结果未知、真实服务须遵守幂等引用；Step 显式 heartbeat/method timeout 与重试预算。
- 客观结果：compile pass；job.json 的 visualize 记为 fail，但失败项全是 harness 误收的 `sdk-source/` SDK 源文件（`flow_not_found`），`src/main/java/hotel/RoomFlow.java` 本身 visualize pass，0 error 0 warning。
- 失败项：无，无需额外 skill 指引。

10/10
