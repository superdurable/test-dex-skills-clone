# 629c512f / C12-climbing-gym-members 评分说明

- 总体质量高：一个 gym 一个 `GymFlow`（Flow ID `gym-<gymid>`，无 Flow timeout，`StopFlow` 整体关闭）；会员目录是 1024 个 FNV-1a 哈希分区的 `member-partitions` AttributeMap，controller 与 RPC 共用 `CanonicalCard` 和 `memberPartition`，只加载/锁定目标分区。
- 并发：写入只锁一个分区实例，`RPCLockConflictError` 带抖动重试 12 次后返回 `ErrTryAgain`（503）；`UpdateMember` 用字段级 patch，同一会员两次并发更新都不会丢。
- 签到日志换了机制：RPC 只往 Channel `check-in-queue` 发布，单写者 Step `appendCheckIns` 批量追加到 `current` 并在满 100 条时归档为不可变 chunk。消费与写入在同一 Step 提交，耐久且不重复，前台之间完全无锁竞争，按规则 2 判为通过。
- 分页用序号游标 `[Before-100, Before)`，最新页锚定 `NextSequence` 快照，最多跨两个 chunk；序号对应的条目不可变，所以同一游标结果稳定。
- 最严重的 Dex 规则问题（轻微）：`GetMember`、`GetCheckInPage`、`OpenGym` 每次先调 `DescribeFlow` 判断 gym 是否 open，多一次调用且存在 TOCTOU；error-handling.md 的 "Missing query targets" 建议直接按 RPC 的 not-active 错误映射，不再额外 `DescribeFlow`。
- 次要问题：写 RPC 不带 Request ID，网络超时后调用方重试 `RegisterMember` 会收到 "exists" 而不是成功；签到时间由 RPC 内 `time.Now()` 记录（SKILL.md 允许记录时间戳，可接受）。
- visualize 的 `lock_requirement_not_declared` 警告：已核实 sdk-go v1.45.16 没有 `WritesRequireLock`，README 的说明属实，锁按调用传入是该版本唯一做法，不扣分。
- rubric 未覆盖的优点：签到异步入队避免了全 gym 单把锁的热点；分区常量和 chunk 大小都注明是持久布局。rubric 未覆盖的缺点：没有自动化测试；Step 自循环在长期运行的 gym 中积累执行记录（README 已说明）。
- 若遵循 core/error-handling.md 的 "Missing query targets"，可去掉读路径上的 `DescribeFlow` 预检；遵循 core/flow.md 的 start identity / Request ID 指南，可让写 RPC 的重试有确定结果。

rubric_passed/rubric_total: 9/9
