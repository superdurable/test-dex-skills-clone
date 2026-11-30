# f84bdcb9 grader notes (C8, Python)

- 整体质量好：Cron schedule（GoToMany 防漂移、两个 Channel 的 AnyOf）、ExecuteFailure 路由、按 export 编号 keyed 的 ChannelMap、TallyExports 单写者计数完成，结构清楚；重试预算 6h10m 显式覆盖三次 2h 尝试。
- 最严重问题（第 8 项）：`retry_failed_export` / `skip_failed_export` 的“是否在等决策、是否已有决策”检查只读了快照（controller 只传 `FAILED_EXPORTS.load(n)` 和 ChannelMap load，没有实例锁）。同时到达的 retry 和 skip 可以都通过检查各发一条消息；等待 Step 只消费一条，剩下那条会决定这个 export 的下一次失败。
- rubric 没覆盖的优点：`request_export_now` / `request_skip_next_export` 在最后一次排程后拒绝请求；`AwaitOperatorDecision` 在 retry 时把条目改成 `retrying`，所以顺序到达的重复决策会被拒绝。
- 第 8 项归因：agent-slip。skills `dex-app-builder/references/core/rpc.md:32` 写明“Only a shared Attribute lock excludes a Step or RPC that declares it”，`rpc.md:51` 写明“A dynamic read-modify-write adds the same instance as a lock and as a load”；agent 只加了 load，没加锁。次要因素：`core/patterns.md:462-470` Manual recovery 模板只写 `rpc retry -> Retry.publish()`，没有提到每个失败只接受一个决策的认领。
- 照 rpc.md:51 做（在 `_decision_options` 里加 `FAILED_EXPORTS` 实例锁，RPC 里检查后删除或标记条目）就能避免。
- 11/12
