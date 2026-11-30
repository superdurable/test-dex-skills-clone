# eacf79d3 / C12-climbing-gym-members 评分备注

- 整体质量高：每个 gym 一个长期 `GymFlow`（Flow ID `gym-<gymId>`，没有 Flow timeout），成员目录用 1024 个 FNV-1a hash 分区的 `members` AttributeMap，签到日志按 100 条分块，编译和 `dexcli visualize` 都通过（0 warning）。
- 成员写入：controller 用 `invokeRPCWithOptions` 只锁定并加载目标分区（`gym-service.ts:96-99`），遇到 lock conflict 会退避重试；`updateMember` 只合并传入的字段，所以并发更新同一成员时两个改动都会保留。
- 签到没有照参考答案用加锁 RPC 追加，而是 RPC 只把签到 publish 到 Channel，由唯一一个写日志的 Step（`RecordCheckIns`）批量追加，满 100 条在同一次提交里归档。这是等价的持久设计，多个前台签到时也不会争 `current` 的锁。
- 关闭：`closeGym` 走一个单独的 Channel，在 `Wait.anyOf` 里声明在签到之后，排队中的签到会先写完；只有胜出的 Condition 消费消息，所以关闭请求不会丢。
- 查询：`getMember` 和 `getLogPage` 用 `Client.getAttributes` 只读一个实例，不经过 Worker，保证和 RPC 加载选项相同（只读一个实例）。
- 没有发现违反 Dex 规则的严重问题。小问题：字段名拼错成 `beltayCertified`（应为 belay）；`recordCheckIn` 对空卡号直接在 RPC 里 throw `TypeError`，没有返回业务结果；`canonicalCard` 会删掉中间的空格，比 trim 更宽松（业务上可以接受）。
- rubric 没覆盖到的：签到 RPC 只表示"已入队"，日志是最终一致，demo 靠轮询确认；归档在第 101 条到达时才发生（`current` 满 100 条时还留在 `current`），符合"最新页是实时视图"。
- 没有失败项，所以没有需要对应 skill 指引的失败。
rubric_passed/rubric_total: 9/9
