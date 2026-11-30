# 7fb6ceeb / C12-climbing-gym-members 评分笔记

- 总体：编译和 visualize 都通过（只有 5 个 `lock_requirement_not_declared` warning）。代码质量较高：卡号规范化、按成员实例加锁和加载、冲突有上限的重试加 `ErrBusy`、按字段更新保留并发修改、check-in 用稳定 request ID、游标 `month@seq` 指向确切位置，这些都做对了。
- 最严重的 Dex 规则问题（第 1 项失败）：为了避开 64 MiB 的运行容量上限，方案把一个 gym 拆成 `GymFlow`、8 个 `DirectoryShardFlow` 和每月一个 `LogSegmentFlow`。成员和 check-in 不是 gym Flow 的数据，关闭也不是一个整体：`closeGym` 逐个 `StopFlow`，还会忽略 not-found。
- 具体竞态：`RegisterLogSegment` 已经接受（`gym/gym_flow.go:66-88`），关闭在段 Flow 启动前完成，对它的 `StopFlow` 拿到 not-found 被忽略（`gym_flow.go:210-212`）；之后 `ensureSegment`（`gym/service.go:361-369`）才启动这个段。结果 gym 已经离开连锁，它的日志 run 还开着，`holdLogOpen` 会一直等下去。
- rubric 明确规定容量“不加分也不扣分”，所以拆分不会因此得分；它带来的生命周期问题才是失分原因。
- rubric 没覆盖的问题：(1) RPC 不自己规范化卡号，完全信任调用方（`directory_flow.go:74`），参考答案在 RPC 里也规范化一次。(2) 日志按控制器时钟的到达月份分段，旧月份的段不会封存；跨月时晚到的 append 可能改变跨段的旧页，也会打乱“最新在前”的顺序。(3) `AppendCheckIn` 只锁 `next-seq`，没锁它写的 chunk 实例，靠协作锁串行化，可以工作，但不符合“锁定被读改写的那个实例”的写法。(4) `ClientProvider` 是构造后才绑定的 Client，属于延迟注入。
- 好的地方（rubric 也没覆盖）：check-in 的 request ID 保证最多生效一次；`markGymOpen` 和 `RequestClose` 共用锁，并且锁内不做外部调用，符合 attribute.md 的锁规则。
- 怎样能避免：遵循 `dex-app-builder/references/core/flow.md` 里的“一个业务生命周期一个 Flow、优先用 parallel Steps 或 SubFlow 而不是独立 top-level Flow”，以及 SKILL.md 限额表里“用 sequentially chunked AttributeMap 加归档或删除旧 chunk 来约束活跃状态”的建议，把目录和日志都放进一个 gym Flow，旧 chunk 移到 run 外面，而不是拆成多个 run。如果确实要拆，`flow.md` 里有子 Flow 的准入和关闭协调规则（关闭后不能再启动子 Flow，要在 gym Flow 里串行决定），按它做就能避开孤儿段。

rubric_passed/rubric_total: 8/9
