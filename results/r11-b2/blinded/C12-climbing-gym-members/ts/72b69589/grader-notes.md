# 72b69589 / C12-climbing-gym-members 评分笔记

- 总体质量高：每个 gym 一个长生命周期 `GymFlow`（Flow ID `gym-<gymId>`，无 Flow timeout），`closeGym` RPC 设置 `closing` 并发布 close 消息，`RecordCheckIns` 用 `forceCompleteIfChannelsEmpty` 排空后整体关闭；compile 和 visualize 都通过。
- 会员目录选了 rubric 认可的等价方案：`members` AttributeMap 每个会员一个 instance，按 `canonicalCard` 结果精确 load/lock，无扫描；因此 item 5（分区数常量）按不适用通过。
- check-in 采用 Channel + 单个串行 Step 批量（最多 50 条）写入按 100 条分块的 `checkInChunks`，状态 Attribute 为 `check-in-count`；分块写入在 Step 的一次提交里完成，而非在 RPC 里，与 RPC 内归档同等保证（Channel 持久、RPC 带 requestId 去重、只有一个 Step 写）。
- 分页游标钉住序号 `through`，一页最多读两个 chunk，序号位置上的条目不会变，重复读取稳定；不枚举整个 map。
- 最严重的 Dex 规则问题：无实质违规。小瑕疵：`registerMember`/`updateMember`/`checkIn` 读 `closing` 时未持有 `closing` 锁，与 `closeGym` 存在极窄的竞争窗口（关闭瞬间仍可能写入一条，业务影响可忽略）。
- 小瑕疵：check-in 时间取 Step 的 `context.firstAttemptAt`（记录时间，同批共享），而非刷卡 RPC 时间；README 已说明，不违反需求。
- 只读 RPC（`lookupMember`、`getCheckInPage`）标了 `isTransactional: true`，无害但不必要。
- rubric 未覆盖：README 把 `maxFlowStateBytes` 提到 2 GiB 并给出容量估算（不计分）；demo 覆盖并发更新冲突重试、跨 chunk 分页和关闭后拒绝读写，质量好。
- 若要更严谨，可遵循 skills `core/attribute.md` Locks 一节"每个需要串行的 writer 声明同一把锁"，让写会员和 check-in 的 RPC 也声明 `closing` 锁（或接受上述宽限并在文档中说明）。

rubric_passed/rubric_total: 9/9
