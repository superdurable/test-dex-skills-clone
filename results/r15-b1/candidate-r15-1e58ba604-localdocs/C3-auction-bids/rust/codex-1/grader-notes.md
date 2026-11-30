# 634a1364 / C3-auction-bids 评分笔记

- 总体：Rust 实现可编译、`dexcli visualize` 通过；状态有界（每个 bid 一个 AttributeMap instance，超出 2,000 即删除），分页、状态读取、controller 都完整，README 和集成测试也较充分。
- 但核心设计没有采用 inbound event loop：`PlaceBid` 带 `LOT.lock()`（`src/flow.rs:152`），在 RPC 里对 `lot-state` 做 read-modify-write 并写 bid map；并发出价会撞 `RpcLockConflict`，只靠 controller 的退避重试（`src/controller.rs:89`）掩盖。
- 最严重的 Dex 规则问题：并发出价通过 Attribute 锁串行化，违反 "RPC only validates and publishes, writes no Attribute a Step reads or locks"（`references/core/patterns/channels-and-updates.md`、`polling-and-timers.md#idle-timer-with-resolution`）。Server 层面合法出价仍可能因他人同时出价被拒，只是客户端重试了。
- 第二个失败：30 天无活动的判定用 `now_ms()` 与存储的 `idle_deadline_ms` 比较（`flow.rs:262-268`、`flow.rs:278`），Timer 时长从时间戳推算，不以 `HasTimerFired` 决定 unsold 结束；`PlaceBid` 也用 Worker 时钟判断过期。
- `WaitForInactivity` 的 Execute 持有 RPC 也要的 `lot-state` 锁（visualize 提示 `locked_method_uncertain_call`），Execute 运行期间所有出价都会锁冲突。
- 第 3、5 项按"不同机制、同等保证"判通过：bid 在 RPC 中原子提交且序号来自锁内状态，不会丢失或乱序；结束与出价共享同一把锁，结束前接受的 bid 都已记录。
- rubric 未覆盖：controller 端也做校验（好）；request ID 重放与 `IdReusePolicy::Disallow`（好）；金额用十进制字符串避免浮点（好）；unsold 状态要等 Timer 对应的 Execute 运行后才写入 `lot-state`（读状态可能短暂滞后）。
- 如果遵循 skill 的 Idle Timer with Resolution 规则（RPC 只 publish 到 `bids` Channel，单一等待 Step 用 `AnyOf(bids.at_least(1), endRequests.for_one(), Timer)` 追加并回到自身，结束 Step 用 `force_complete_if_channels_empty`），第 2、6 项都可避免；配合 sequentially chunked AttributeMap 规则即可保持有界。

rubric_passed/rubric_total: 14/16
