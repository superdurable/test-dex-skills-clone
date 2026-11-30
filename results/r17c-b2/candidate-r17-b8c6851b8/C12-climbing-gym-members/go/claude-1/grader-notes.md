# 8b7d6ef2 / C12-climbing-gym-members 评分笔记

- 整体：Go 编译通过，代码整洁。会员目录用每个会员一个 AttributeMap instance（名字是规范化卡号），调用方按这个名字锁并加载，字段级更新加 lock conflict 重试，并发正确性好。但整体拆成 `GymFlow`、16 个 `MemberShardFlow` 和按月的 `CheckInSegmentFlow`，`dexcli visualize` 失败（`GymFlow` 缺 `GetRPCs`，三个 Flow 都缺 `GetDexDisplay`/`GetDexSummary`）。
- 最严重的 Dex 规则问题（item 1）：`GymFlow` 不拥有任何部分。controller 逐个启动 16 个 shard Flow（`gym/app.go:124`），check-in 时临时启动月份 segment（`gym/app.go:325`），离开时逐个 `StopFlow`（`gym/app.go:185`）。没有一个 Flow 持久地启动并关闭这些部分，中途失败会留下半开的 gym。与 `LeaveGym` 并发的 check-in 在 gym 离开后还能重新打开 segment，留下孤儿 run。
- item 5：`ShardCount = 16`（`gym/flows.go:18`）决定会员落在哪个 Flow，代码里没有注释说明它是持久布局、改了会把会员移到别的 Flow。
- item 6：每条 check-in 一个 map instance（`gym/flows.go:163`），没有做 100 条一块的 chunk。每 gym 有几百万条很小的记录，per-instance 开销占主导。
- 评分标准没覆盖的好处：`UpdateMember` 只改传入的字段，两个同时的更新都能保留；锁冲突重试复用同一个 RequestID；`GetMember` 只读一个 instance，不经过 Worker。
- 评分标准没覆盖的问题：锁只在 invoke options 里传，RPC 定义没有声明 `WritesRequireAttributeLock`（visualize 有 warning），别的调用方漏传锁就会出现 lost update。`ListCheckIns` 的 `Seq=-1` cursor 读的是过去月份的实时 count，`RecordCheckIn` 又接受任意 `at`，月份边界上时钟偏慢的前台写入会让旧页变化。`LeaveGym` 只停 joined 到 now 之间的月份。
- 能避免失败的 skill 指导：`core/flow.md`「Own downstream starts durably」和自检项 "Does one owning Flow durably start dependent work"（item 1）；`core/self-check.md` 第 4 条 Persisted layout，要求把 partition count 定义成带注释的常量（item 5）；`core/attribute.md` "Group very small records into bounded chunks"，以及 `core/patterns.md` 里把追加型历史指向 Sequentially chunked AttributeMap 的那一行（item 6）；Go FDG 2.0 要求定义 `GetDexDisplay`/`GetDexSummary`（visualize）。

rubric_passed/rubric_total: 6/9
