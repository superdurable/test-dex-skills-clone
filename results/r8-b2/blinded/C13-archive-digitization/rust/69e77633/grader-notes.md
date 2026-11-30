# C13 run 69e77633 评分笔记

- 整体质量高：`StartDigitization` 用 `go_to_many` 启动 OCR 和 color 两条独立 lane，每条 lane 是 `Gate -> Box -> Gate(i+1)` 的循环，一次 Execute 只处理一个 box；编译与 `dexcli visualize` 均通过。
- 暂停用 Gate 的 WaitFor 中 `AnyOf(Timer 1 min, 每条 lane 自己的 wake-up Channel)`，是 durable Timer，stop 可以提前唤醒，设计合理。
- stop 边界比要求更强：Gate 的 Execute 与 `StopDigitization` RPC 共享 `stop-reason` lock，stop 要么在 Gate 决定之前提交（不再开新 box），要么之后（已放行的 box 跑完）；Box 的 Execute 从不被取消。
- 所有 lane 终点都用 `graceful_complete`，包括 retry 用尽后的 `*LaneFailed`，run 只在两条 lane 都结束后完成。
- 每种 kind 只写自己的 done/state Attribute，controller 用 `get_attributes` 一次读出，`stopped_early` 由 state 推出。
- 幂等 reference 是 `collection/box-N`，没有显式带 kind，但分别发给两个不同的服务，Flow ID 由 collection 确定，所以与 FlowID+kind+box 等价，判为通过。
- 最严重的 Dex 规则问题（item 11）：Rust 的 Step handler 是同步的，服务调用会阻塞、无法观察取消；`services.rs` 的 `recognize_text`/`correct_colors` 不带 client timeout，代码和注释也没说真实 client 有超时。method timeout 到期后 Worker 放弃这次执行，但阻塞线程仍在跑，retry 可能和卡住的调用并发。heartbeat timeout（30 分钟）和有界 retry 都是对的。
- 遵循 skill 中关于长时间 Step 时间预算的指导（不能观察取消的阻塞调用要带自己的 client timeout，并且长于最长的健康调用）就能避免这一项失败。
- rubric 没覆盖的优点：start 用稳定的 `request_id` 加 `ignore_already_started`，stop RPC 是幂等的，controller 遇到 `RpcLockConflict` 会退避重试，`box_count` 做了校验，Flow timeout 按 2,000 box 估算。
- rubric 没覆盖的小问题：Flow ID 只由 collection 推出，同一 collection 以后重新数字化时会用到同样的 reference，真实服务可能因此去重而跳过；参考答案也有同样的问题，所以不扣分。
- 10/11
