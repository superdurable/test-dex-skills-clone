# cfb060ee / C14-ambulance-dispatch 评分说明

- 整体质量：较高。编译与 `dexcli visualize` 通过；三个 provider 竞速、五站取前两名、撤回其余请求、稳定 dispatch reference、只读 RPC 视图都实现正确，controller 用 incident number 派生 Flow ID 并以 address 参与 request_id，重复上报安全。
- 设计偏离：没有用 skill 推荐的 "winner 返回 `cancel_sibling_step`" 和 `Join` + `for_branches`，而是两处都用 "分支发布到 Channel + 单个消费者 Step（`AwaitLocation` / `AwaitCrews`）+ `cancel_step` 按类型取消"。按提交顺序取结果、结果持久、无重复效果，判为等价替代并通过 item 1/3/4/5。
- 最严重的 Dex 规则问题：没有违反规则的问题。最值得注意的是 first-win 多了一跳：winner 提交后，要等消费者 Step 调度并提交，loser 才被取消，按分钟计费的请求会多开一小段时间；skill `patterns.md#first-win-parallel-steps` 的 winner 直接 sibling cancel 可以消除这段延迟。
- 冗余：`WithdrawOtherRequests` 再撤回一次被取消的请求（取消路径已在 `RequestCrew` 内撤回），因为 withdraw 是幂等的，所以无害，但多了一个 Step 和失败路由。
- 时限：两个长时 Step 都有 600s execute timeout 和 30s heartbeat timeout，并在 300ms 轮询里 heartbeat，取消在轮询间检查；fake 的阻塞调用没有设单次 client timeout（推荐项，不计分），真实服务应给 open/poll 加短超时（`rust/primitives.md` 的 "short timeout and check is_cancelled"）。
- rubric 未覆盖：三家 provider 全部失败时 `force_fail`，并允许按 `AllowIfPreviousFailed` 重新上报（合理）；`RequestCrewGaveUp` 不发布答复，如果超过三站放弃，`AwaitCrews` 会永远等待（题目说站点不会拒绝，影响小）；dispatch reference 用 crew_id 而不是 station_id，前提是 crew_id 在同一事件内唯一。
- 若遵循 skill 的 First-win 与 Partial join 小节（winner sibling cancel、Join `for_branches(round, 2)` + `cancel_sibling_step`），设计会更直接、少一个中间 Step，也少一个 Channel。

rubric: 10/10
