# C13 grader notes: 25073af3 (Rust)

- 整体质量高：单一 `DigitizeBox` Step 类型带 `WorkKind` 输入，由 `LaunchTracks` 一次 `go_to_many` 并行启动两种工作，rubric 第 1 条明确允许这种形状。每箱一次 Execute，自跳到下一箱；1 分钟暂停是 WaitFor 里的 `Timer`，并与按 kind 区分的停止 Channel 做 `any_of`，停止请求在暂停期间也能立即生效。
- 停止 RPC `RequestStop` 持 `stop-requested` 锁写 Attribute 并发 Channel；Execute 在调用服务前检查，写 `stopped_early` 后 `graceful_complete`。两条分支都以 `graceful_complete` 结束，没有 `ForceComplete`。
- 幂等：reference 为 `<flowId>-<kind>-<box>`，box 编号在已提交的 Step 输入里推进；services-log 中 6 次调用均 applied，无重复、无多 reference。
- 时间预算：method/heartbeat timeout 均 23 分钟，重试 8 次、4 小时上限；阻塞式 reqwest 设 22 分钟 client timeout（Rust 阻塞调用不能观察取消，client timeout 是推荐做法，这里做到了）。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：`on_execute_failure_proceed_to(RecordBoxFailure)` 记录重试耗尽的箱号并优雅结束该 kind；controller 校验 box 数 1..2000；stop 对 `RpcLockConflict` 做有界退避，对已结束的 Flow 返回 `AlreadyFinished`。
- rubric 未覆盖的小问题：flow.rs:192-193 注释称"重试保留第一次 attempt 的快照"，SDK 文档（attribute.rs 关于重试可见性的说明）没有给出这个保证，属未经核实的说法；若 stop 在两次 attempt 之间提交，重试可能把一个已开始但失败的箱标为 stopped early，不过 rubric 接受的停止边界允许这种情况。visualize 的 3 条 `unused_resource` warning 来自通过 `WorkKind::progress()` 间接访问 Attribute，不影响正确性。
- 启动的 `request_id` 是 `start-{box_count}`，只按箱数区分；因为 Flow ID 由 collection 哈希得出，所以不影响结果，但 request id 起得不够精确。

rubric_passed/rubric_total: 11/11
