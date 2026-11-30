# 62d34845 / C12-climbing-gym-members 评分笔记

- 整体质量：设计扎实，业务行为全部满足。每个 gym 一个 `GymFlow`（`gym-<id>`），它在 Step 里用稳定 Request ID 启动 16 个 `MemberDirectoryFlow` 分片，按会员卡分 instance，按实例 lock+load；check-in 走 Channel 加单一排序 Step，写入 100 条一块的链式分块，每 50 块归档进不可变的 `LogSegmentFlow`；关闭时由 `closeGym` 统一停掉所有子 Flow。还主动处理了 64 MiB 单 run 容量问题（不计分）。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，没有修。三个 Flow 都缺 `GetDexDisplay`/`GetDexSummary`，4 个 Step 缺 `dex:group`/`dex:explanation`，`LogSegmentFlow` 缺 `GetRPCs`。另有 warning：`members` 被两个 RPC 写，但定义没有声明 `dex.WritesRequireLock()`（controller 实际加了锁，运行时正确）。
- 次要问题：用 `GoTo(appendCheckIns)` 自循环处理几百万条 check-in，Step 历史会无限增长；`closeGym` 用 `ForceComplete`，不 drain `CheckIns`，关闭前最后排队的 check-in 会丢（gym 离开时可以接受）；check-in 超时重试会重复（README 已说明）；`flows.go:340-341` 有占位的死代码 `var _ = context.Background`。
- rubric 没覆盖到的：好的一面，Client Attribute read 读单个 instance 和读页的方式与 skill 一致；分页 cursor 锚定绝对序号，旧页稳定；归档段 Flow 用 initial attributes 一次写成，删除 gym 里的块和推进 `SegmentsArchived` 在同一次提交里。不好的一面，rubric 不检查 visualize 诊断，也不检查锁需求是否声明。
- RPC 不自己再做 canonicalize，依赖 controller 传入规范化的 key。因为 instance 由 controller 加载和加锁，所以判通过；更稳妥的做法是像参考答案那样在 RPC 内再规范化一次。
- 避免失败的 skill 指引：`dex-app-builder/SKILL.md` 要求 handoff 前修掉所有 `dexcli visualize` error 诊断（FDG 2.0 directive 和 view RPC）；`references/core/testing.md` 和 `verification-handoff.md` 讲了「Declared lock requirements」，照做能消掉锁需求 warning。
- 9/9
