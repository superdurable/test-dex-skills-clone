# 1245b35a / C12-climbing-gym-members 评分说明

- 总体质量：设计正确，结构接近参考答案。每个 gym 一个长期 `GymFlow`（无 timeout，`StopFlow ForceCompleteFlow` 整体关闭），成员目录用 FNV-1a 哈希分区的 AttributeMap，签到日志用 `current` + 按首序号命名的归档 chunk。compile 和 visualize 都通过，`integration_test.go` 在真实 dev server 上跑通了 102 次签到、翻页重读和旧页。
- 并发：`Save` 只锁目标分区实例（`controller.go:89`），另加 `ExpectedRevision` 乐观校验（`gym.go:107`），同一成员并发更新时一方会收到 lock conflict 或 `Conflict=true`，不会丢失修改。
- 分页：用户没有用“一页一 chunk”，而是用以序号为锚点的快照 token（`anchor`，`Next = anchor-100`），每页最多加载 current 加两个 chunk。条目追加后不再变化，所以重读同一 token 稳定，符合 rubric 中“anchored token 也通过”的条款。
- 最严重的问题（item 5 失败）：分区数是 `gym.go:90` 里的魔法数字 `4096`，没有命名常量，代码里也没有注释说明它是持久布局、改动会移动所有 key。skill `references/core/patterns.md:862` 和 `self-check.md:10` 要求把分区数定义为命名常量，并注释说明它是持久布局、改动会移动 key。照做就能避免这一项失败。
- 次要问题：`SaveMember` 的锁只靠调用方在 invoke options 里传入（visualize 给出 `lock_requirement_not_declared` warning，`gym.go:50`）。如果另一个调用方忘了加锁，就会出现无锁的读-改-写。参考答案也是这样做的，在 v1.45.16 中不算违规，但值得注意。
- 命名：`Bucket`、`Log`、`State` 和 attribute 名 `log` 偏泛，不如 `MemberPartition`、`CheckInChunks` 精确，不扣分。
- rubric 没有覆盖的部分：好的一面，所有变更 RPC 都强制带 RequestID 去重，open 用 RequestID 加 IgnoreError 实现幂等，README 也如实说明了 64 MiB state 容量的限制。不好的一面，controller 遇到 lock conflict 不自动重试，交给调用方处理（rubric 允许）。签到时间用调用方传入的值，不在 Flow 里读时钟，这一点正确。
- 8/9
