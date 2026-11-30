# C14 ambulance dispatch / 24533d2e 评分笔记

- 整体质量：较好。compile 和 visualize 都通过；首胜、取消、派车幂等、Client 读取都正确，fake 带审计日志，便于演示。
- 首胜做了两跳：赢家先 `go_to(AcceptLocation)`，再由它持 `LOCATION.lock()` 执行 `cancel_step(&GeocodeWithProvider)`。保证与 skill 写法等价，但取消晚一次 Step 调度才生效。skill 写法是赢家自己 `.cancel_sibling_step(&Same)`。
- 五个站点没用 Join，改用 `RecordCrewAnswer` 加 `ANSWERS.lock()` 计数：第二个答复同时 `cancel_step(&RequestCrew)` 和转去派车。结果正确，但偏离了 skill「first k of n 用 Join `for_branches`」的指引。
- 最严重的 Dex 规则问题：Rust 里阻塞的 provider/station 调用（`services.rs` 的 `geocode_open/poll`、`crew_request_open/poll`）没有单次调用 timeout 参数。循环只在两次调用之间检查 `is_cancelled()`。单次调用挂住时线程一直阻塞，计费请求也关不掉。
- 照 skill `rust/primitives.md`「First-win losers and branches of a cancelling join give each call a short timeout and check `context.is_cancelled()` after it returns」去写，就能避免这个问题。
- rubric 没覆盖到的（好的一面）：heartbeat 30s、每 300ms 发一次 heartbeat，attempt 有上限；late answer 和未选中的站点用幂等调用撤回；派车失败转到 `RecordDispatchFailure`。
- rubric 没覆盖到的（坏的一面）：用锁计数代替 Join，当前 rubric 只能按「等价机制」放行；首胜多一跳取消也没有扣分项。另外三家都失败时 `force_fail`，不计分。
- 9/10
