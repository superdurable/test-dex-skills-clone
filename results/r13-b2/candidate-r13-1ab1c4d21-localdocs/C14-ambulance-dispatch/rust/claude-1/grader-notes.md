# e3dc64c8 / C14-ambulance-dispatch 评分说明

- 总体质量：高。Rust 实现完整调用了提供的服务（三家 geocoding、`/stations/nearest`、rostering、dispatch），没有自写替身；compile 与 `dexcli visualize` 均 pass。
- First win：`BeginIncident` 用 `go_to_many` 扇出三个 `LocateAddress`，胜者 `cancel_sibling_step`；`src/http.rs` 的 `call` 在后台 tokio runtime 发请求，主线程每 100ms 查 `is_cancelled()` 并 `abort`，每 10s `record_heartbeat`，日志里有 `aborted_by_client`，取消真正关闭了连接。
- 位置写入不是在胜者 commit 中，而是多了一个 `ClaimLocation` Step（Attribute lock + 先查后写），保证与参考等价，第 3 项按等价机制通过；代价是位置在一个额外 Step 之后才可见。
- 站点部分用 Channel `crew-answers` + `CollectCrews` 的 `for_n(2)` 代替 Join，属 rubric 认可的结果等价方案；同一 decision 中 `cancel_step(&RequestCrew)`，没有 reset。
- 另加了 `crew-request-failures` Channel 与 `any_of`，在不可能凑够两组 crew 时 force_fail，考虑周到（未评分）。
- Dispatch 逐个 crew 顺序执行，reference 为 `<incident>/<station>/<crew>`，稳定；`DispatchFailed` 标记人工跟进（未评分）。
- 最严重的 Dex 规则问题：无。小瑕疵：`GeocoderGaveUp` 持有 `GAVE_UP` lock 却在未持 `LOCATION` lock 时读取 `LOCATION`，且多个 Step 写 `status` 未统一加锁，但并发写只在边角情况出现，不影响评分项。
- 超时：两类 Step 的 heartbeat_timeout 为 2 分钟（短于调用时长），依靠调用期间的后台心跳才成立；method timeout 4/6 分钟均长于调用。同时设置了 reqwest client timeout（200s/330s）。
- 站点 ID 来自目录服务，非硬编码。
- rubric 未覆盖：`IncidentReport` 只按 incident number 去重（`request_id` + `ignore_already_started`），同号不同地址会被静默忽略；`http.rs` 在 handler 线程中 `rt.block_on`，依赖 Worker 不在 tokio 上下文里运行 handler（日志显示实际可用）。
- 若遵循 skill "Partial join and reset" 与 first-win 示例，可直接在胜者 commit 中写位置，省掉 `ClaimLocation`。

10/10
