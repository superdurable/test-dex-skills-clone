# C12 d16fc4b7 评分说明

- 总体：代码质量较高，compile 和 visualize 都通过。hash 分区、canonicalization、按 bucket 加锁并用同一 request ID 重试、patch 式更新、chunk 日志和稳定的 `day:seq` cursor 都做对了，README 也写清了假设。
- 最严重的 Dex 规则问题：Flow 边界错了。为避开 64 MiB 的 run 状态上限，一个 gym 被拆成 `GymFlow`、16 个 `MemberShardFlow` 和每个 UTC 日一个 `CheckInDayFlow`，全部是 top-level Flow。member 和 check-in 都存在 gym run 之外。`CloseGym`（gym/service.go:160）在 API 里依次 TerminateFlow，并不原子，多年运营后要停几千个 day Flow；`OpenGym` 也在 API 里串行发起 17 次 `StartFlow`。rubric 第 1 项因此不通过。
- 次要问题：`AppendCheckIn` 只锁 `DayCursor`，靠这把所有 writer 共用的单例锁来保护对 `current` 的 read-modify-write。这样能正确串行，但 visualize 报了 `lock_requirement_not_declared` warning。`ensureDay` 每个新日要跨 Flow 调用三次（RPC、StartFlow、DescribeFlow），只靠进程内的 `sync.Map` 缓存兜底。
- rubric 没覆盖的地方（好的一面）：它显式考虑了 run 的容量，并用 IDReuseDisallow 加 request ID 让 open 和 close 可以安全重复。rubric 明确规定容量不计分，但这个方案正是为容量才付出了 Flow 边界的代价。
- rubric 没覆盖的地方（坏的一面）：skill 提到 "Frequent concurrent appenders go through a Channel"，而 check-in 由每次 RPC 加锁追加。reference 也这样做，所以不扣分。
- 可以避免失败的 skill 指引：dex-app-builder `references/core/flow.md` 的 "Find the Flow boundary"。directory、log 和 gym 的 owner 与生命周期相同（第 1 问答 no），应当放进同一个 Flow 的 AttributeMap。同一文件的 "Own downstream starts durably" 禁止在 API 里串行发起依赖的 top-level start 和 stop。SKILL.md 的 "one Flow per business lifecycle" 也是同一条规则。

rubric_passed/rubric_total: 8/9
