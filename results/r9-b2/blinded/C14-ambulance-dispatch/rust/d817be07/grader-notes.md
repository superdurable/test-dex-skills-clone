# d817be07 / C14-ambulance-dispatch 评分笔记

- 整体质量：较高。compile 和 visualize 都通过。两个并行阶段都是每个 provider 或 station 各一个 Step 执行，取消信号由 fake 轮询 `ctx.is_cancelled()` 处理；dispatch reference 稳定（`flow_id:station_id:crew_id`）；Attribute 和 Channel 都已声明；controller 用 incident number 派生 Flow ID，同号不同地址时拒绝。
- 与参考答案的主要差异：两阶段都用 Channel 收集结果（`LOOKUP_REPLIES`、`CREW_REPLIES`），不用 winner 自己的 sibling cancel，也不用 Join 的 fork/endBranch。geocode 阶段由 `ChooseLocation` 在同一个 commit 里写 `LOCATION` 并 `cancel_step`；选 crew 阶段由 `SelectCrews` 等 `for_n(2)` 后 `cancel_sibling_step(&request_crew)`。只有一个 round、不 reset，按 commit 顺序判定，持久化和不重复的保证相同，所以按等价方案判 pass。
- 最值得指出的偏差（不算违反规则）：skill `channel.md` 和 `patterns.md` 推荐用 Join 汇合并行分支；`product-discovery.md` 也允许“Channels for quorum”。本方案的 Channel count 是正确的 quorum 写法，但不是推荐写法。另外 first-win 多了一跳 collector：从 winner commit 到 cancel 之间，loser 还会多计费一小段时间。
- rubric 没覆盖的问题：`RequestCrew` 和 `DispatchCrew` 复用 `provider_options`（最多 3 次尝试），却没有 `ExecuteFailure` 路由。只要有一个 station 的 rostering 调用连续失败，整个 incident 就会失败，即使其他 station 已经回复。参考答案对 station 用默认 retry。
- 180s 的 execute/heartbeat timeout 能限住每次尝试，但需求说 provider 可能要“a few minutes”才回复，超过 3 分钟的回复会被截断并重试。heartbeat timeout 等于方法 timeout，可以接受。
- client timeout：fake 是阻塞轮询，自己会检查取消，没有真实 I/O，所以无需 client timeout；换成真实服务时，Rust 的阻塞调用应该加短的 client timeout（skill `rust/primitives.md` 有建议）。
- 额外加分项：`CloseLookups` 和 `WithdrawRequests` 显式向 provider 发送关闭和撤回（标记文件模拟），即使取消信号来不及送到也能释放；`IdReusePolicy::Disallow` 加 request_id 让同一 incident 重复上报是幂等的。
- 若遵循 skill：照 `patterns.md` 的 First-win（winner 返回 `cancel_sibling_step`）和 Cancelling partial join（Join `for_branches(round, 2)`）来写，就能去掉 collector 那一跳，也和推荐写法一致；按“Decide whether an exhausted branch fails the operation”给 station 分支加失败路由，就能避免单个 station 失败拖垮整个 run。

rubric: 10/10
