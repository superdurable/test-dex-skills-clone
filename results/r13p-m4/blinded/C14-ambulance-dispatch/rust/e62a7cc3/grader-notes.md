# C14 e62a7cc3 评分说明

- 总体：Rust 代码工整，编译和 `dexcli visualize` 都通过，HTTP 调用、取消轮询（`run_http` 轮询 `context.is_cancelled()`）、超时预算和 dispatch reference 都处理得认真；但两个核心并行结构都没有用 Dex 建模。
- 最严重的 Dex 规则问题：把 first win（三家 geocoding）和 cancelling partial join（五个 station）都写成了单个 Execute 内的 `FuturesUnordered` 进程内竞速（`src/services.rs:90-102`、`152-176`）。Worker 崩溃或 Step 重试会让全部请求重新发起，单个 provider/station 的重试和失败对 Dex 不可见，也没有 per-branch 的持久结果。rubric 1 明确把"one Execute that races three calls in-process"列为失败。
- 因此 item 1、2、4、5 失败；item 3、6 按业务结果判通过（只记录第一个位置、迟到回答被丢弃），机制问题已在 1、4 扣分。
- rubric 没覆盖的好处：dispatch 失败有 `on_execute_failure_proceed_to(RecordUnconfirmedDispatch)` 记录未确认的 reference；station directory 用的是提供的服务（不是写死的列表）；Flow ID 只用 incident number（与参考一致），地址做 `request_id`。
- rubric 没覆盖的问题：所有 provider 都失败时 `force_fail`（不计分）；SelectCrews 重试时会重新向五个 station 要 crew；每个 Execute 内新建 tokio runtime，可行但不是惯用写法。
- 如果遵循 skill 的 "Partial join and reset" 和 first-win（`GoToMany` 同一 Step type + 胜者 sibling cancel、每个 branch `ExecuteFailure` 路由到 `DeadEnd`；station 用 Join `forBranches(round, 2)` + cancel siblings）以及"每个外部调用一个 Step"的原则，item 1、2、4、5 都可以避免。
- 客户端超时：所有 HTTP 调用都有 `tokio::time::timeout`，且取消信号可观测，符合 item 10。

6/10
