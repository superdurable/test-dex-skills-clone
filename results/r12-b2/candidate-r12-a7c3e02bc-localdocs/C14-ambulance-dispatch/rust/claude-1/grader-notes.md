# fe3e8c55 C14-ambulance-dispatch 评分笔记

- 整体质量高：compile 和 visualize 都通过；first win 用同一个 `Geocode` Step 类型 GoToMany 三次，赢家 `cancel_sibling_step(&Geocode)`；有界 retry 加 `GiveUpGeocoder` failure route；派车 reference 由 Flow ID、station ID 和 crew ID 组成，重试时不变。
- 没有发现严重的 Dex 规则违规。WaitFor 只有 `ANSWERS.for_n(2)`；所有 Attribute、AttributeMap 和 Channel 都已在 schema 里声明；长调用的 method timeout 和 heartbeat timeout 都设为 600s，取消信号以 `ctx.is_cancelled()` 闭包传给 fake。
- 和参考方案的差异（按等价设计通过）：(1) 第 3 条：location 不是在赢家的 Execute 里和 cancel 同一次 commit 写入，而是由 `RecordLocation` 在 `LOCATION.lock()` 下先检查再写，同样保证只记录一个位置，但多了一个 Step、一把锁和一个短暂窗口；(2) 第 4、5 条：五家 station 用 Channel 加 `for_n(2)`，没有用 Join fork 加 `forBranches(round, 2)`，属于 rubric 列出的 result-equivalent 设计；cancel 用的是 Flow 范围的 `cancel_step`，在只有一轮的前提下与 sibling cancel 等价。
- rubric 没覆盖的优点：被取消或晚到的 station 请求会调用幂等的 `withdraw_crew_request`；另有 `WithdrawStationRequests` 对未选中的 station 补一次撤回，符合 skill 里“用独立、有界、幂等的调用撤回已生效的预留”。派车超过重试次数后进入 `DispatchUnconfirmed`，给调度员看到 unconfirmed 状态（不计分）。
- rubric 没覆盖的问题：(1) 三家 provider 全失败时 `force_fail`（prompt 没说，不计分）；(2) 如果超过三家 station 失败并进入 `StationRequestFailed`，`for_n(2)` 会永远等下去（prompt 说 station 从不拒绝，风险低）；(3) `STATUS` 被多个 Step 写入，靠流程顺序避免并发写；(4) Rust 下真实的阻塞 I/O 没有 client 端超时，fake 只是轮询取消信号，建议实现真实调用时加 client timeout（不计分）。
- 可改进的 skill 指引：patterns.md「Partial join and reset」建议“first k of n”用 Join fork，按它做就能去掉 Channel 和 `STATION_ANSWERS` 的双写；「First-win parallel Steps」要求“Make the winning result durable”，在赢家的 Execute 里直接写 Attribute，就可以去掉 `RecordLocation` 的锁。
- rubric_passed/rubric_total: 10/10
