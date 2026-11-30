# 6a2c5688 / C14-ambulance-dispatch (Rust) 评分笔记

- 整体质量较高：编译和 `dexcli visualize` 都通过；三个 provider 用三个 Step 类型并行，赢家在同一个 decision 里 `cancel_sibling_step` 另外两个；五个站点来自 `GET /stations/nearest`，选中两个后 `cancel_step(&RequestCrew)`；dispatch 引用 `<incident>:<crew_id>` 在重试中稳定。
- 取消信号是真实传到 HTTP 的：`src/http.rs` 每 100ms 检查 `context.is_cancelled()`，取消时 drop 请求 future 关闭连接；services-log 里落选 lookup 和多余的 rostering 请求都是 `aborted_by_client`，`timeout_after_apply` 后的重试被识别为 `duplicate`。
- 时间预算正确：lookup 的 heartbeat 300s / method 230s、RequestCrew 的 heartbeat 400s / method 330s 都长于调用，并且设置了 client timeout（200s / 310s）。
- 没有严重的 Dex 规则违反。
- 与参考答案的机制差异（都按第 2 条判为同等保证）：
  - item 3：location 不在赢家 Execute 的同一次 commit 里写入，而是交给单独的 `AcceptLocation`，在 `LOCATION.lock()` 下 check-then-set；能保证只写一次，但多了一个 Step 和一把锁。
  - item 4/5：没有用 Join `for_branches(round, 2)`，而是用 `RecordCrew` 在 `CREW_STATE.lock()` 下计数，按 `station_id` 去重。skill 的 Partial join and reset（`references/core/patterns/parallel.md#partial-join-and-reset`、`rust/primitives.md` 的 `JOIN.for_branches`）是更直接的做法。
- rubric 没覆盖到的地方：
  - 好的一面：全部 provider 失败、少于两个站点可用、dispatch 失败都有明确的 `force_fail` 和 status；controller 用了 `ignore_already_started` 和 Flow 超时。
  - 不足一：`AcceptLocation`、`GiveUpProvider`、`RecordCrew`、`StationFailed`、`RecordDispatch`、`DispatchFailed` 这些持锁 Step 用的是默认的长重试预算。`control-structures.md` 建议给持锁 Execute 设置短的显式重试预算。
  - 不足二：`IncidentFlow` 的 Flow ID 直接用裸 incident number，没有加 domain 前缀（不计分）。
- INC-1 中有第三个站点在取消提交前已经返回 applied。按 rubric 的「不计分」条款，这种情况可以忽略。
rubric_passed/rubric_total = 10/10
