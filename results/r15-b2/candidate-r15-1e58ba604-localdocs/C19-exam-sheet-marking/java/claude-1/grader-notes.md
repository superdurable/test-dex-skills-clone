# C19 0707fabf 评分笔记

- 整体质量较高：编译和 `dexcli visualize` 都通过；GradingFlow 是顶层 Flow，Flow ID 就是 grading number，用稳定的 requestId 和 `ignoreAlreadyStarted` 启动，AwaitGrading 在带 heartbeat 的 Execute 里用 `waitForFlow` 读 run status；10 个 slot 加两个各 1000 条的 waiting Channel，满足 10 并发和 2000 上限。
- 最严重的 Dex 规则问题（item 2 失败）：controller 允许空的首批，`OpenSession` 在 `n == 0` 时直接 `forceComplete`（SessionFlow.java:137），在这个 Step 之前送到的 sheet 会丢失。应该在 controller 拒绝空批，或者像 item 5 一样用 `forceCompleteIfChannelsEmpty` 加 fallback 结束。
- 第二个问题（rubric 没有覆盖）：`OpenSession` 不和 `submitSheet` 加锁串行。首批接近 2000 时，如果 station 在首个 Step 之前送来 sheet，首个 Step 的 publish 会超过单个 Channel 1000 条的上限，attempt 会失败且不重试，整个 session Flow 失败。参考答案在 RPC 和首个 Step 上都锁 `sheetsAccepted`，正是为了避免这种情况。
- item 4 通过：RPC 只锁单张 sheet 的 map 实例，size check 本身挡不住并发，硬上限来自 server 默认每个 Channel 1000 条的限制（RESOURCE_EXHAUSTED，controller 重试后返回 FULL）。README 写明了依赖这个限制；部署时如果调高这个限制，2000 上限就会失效，但 README 没有提醒这一点。
- item 5 用 in-progress token Channel 代替加锁计数器：已消费但 Execute 还没结束的 token 仍算非空，所以结束判断是原子的，属于等价设计，判通过。
- item 7 用每张 sheet 一条记录的 AttributeMap 和只读 snapshot RPC 计算计数，不是计数器 Attribute 加 Channel size，但一致性相同，判通过。不过每次读都要加载全部 map 实例，session 很长时开销会变大。
- `submitSheet` 除了 validate、size check 和 publish 之外，还写了每张 sheet 的 dedupe 记录，之后 Step 不加锁覆盖这条记录。这接近 skills 里 "RPC writes no Attribute that a Step reads or locks" 的边界，没有判失败。
- AwaitGrading 在一个 Execute 里长时间阻塞（最多 10h，每个 slot 占一个 Worker 线程），`maxConcurrentTasks(64)` 只够大约 6 个 session 同时运行。这属于容量问题，rubric 没有覆盖。
- item 10 做得好：异步 HTTP 加每 20s 一次 heartbeat、70 分钟 method timeout、5 次重试和 8h 总时长、cancellation 检查，还有 65 分钟的 client timeout。
- 能避免失败的 skill 指引：`core/patterns/parallel.md` 和 `channels-and-updates.md` 讲到用 ForceCompleteIfChannelsEmpty 关闭，不要直接 complete；SKILL.md 的 Default limits 讲到单个 Channel 1000 条时，首个 Step 的 publish 失败不会重试；`core/patterns/parallel.md#back-pressure` 讲到 admission RPC 和首个 Step 共用同一个锁。
- 9/10
