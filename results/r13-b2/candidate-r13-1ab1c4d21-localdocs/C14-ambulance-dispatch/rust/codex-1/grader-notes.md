# C14 c6afdfc8 评分笔记

- 总体质量高：Rust 解答直接调用所提供的服务，没有自写 stand-in；编译和 `dexcli visualize` 均通过（仅 2 个 `unused_resource` warning，`incident` 只经 `initial_attribute` 写入、`failure` 经 helper 写入，属分析器误报性质）。
- 首胜查找用的是“三个 `LocateAddress` 发布到 Channel `location-replies` 后 `dead_end`，由兄弟 Step `SelectLocation` 等 `for_one` 并 `cancel_sibling_step`”的收集者形态，而非 winner 自己取消。按评分规则 2 判为等价设计：取消仍在同一个 Dex decision 里提交，只多一次 Step 调度的延迟；`location`/provider 只由 `SelectLocation` 写入，与取消同一 commit。
- 五站点用 Channel `crew-replies` + `for_n(2)` + `cancel_sibling_step(RequestCrew)`，正是 rubric 第 4 条列出的 result-equivalent 形态；站点 ID 来自 `GET /stations/nearest`，不是硬编码。
- 取消信号：`services.rs:172-196` 以 20ms 轮询 `context.is_cancelled()` 并用 `tokio::select!` 丢弃 HTTP/1.1 请求（带 `Connection: close`），日志中每次运行的落败 lookup 和三个站点请求都是 `aborted_by_client`，证据充分。每个调用还有 reqwest per-call timeout（185s/305s/10s）。
- 最严重的 Dex 规则问题：无。时间预算正确（heartbeat 195s > 3 分钟、315s > 5 分钟），WaitFor 不调用外部系统，persistence schema 完整。
- 小问题（未计分）：在 Step Execute 内对独立 tokio runtime 调 `block_on`，依赖 SDK 在非 runtime 线程上执行 handler，可移植性一般；`Phase` Attribute 与 run 状态部分重复；三家供应商全部失败、站点不足两家、dispatch 未确认时一律 `force_fail`，属于 prompt 未规定的行为，处理合理。
- rubric 未覆盖的优点：dispatch 失败路由到 `DispatchUnconfirmed` 并汇总，`FinishIncident` 等两个 dispatch 结果；Flow ID 用 sha256 摘要，避免 incident number 的非法字符问题。
- rubric 未覆盖的风险：dispatch reference 用 incident number + crew_id，同一 incident number 换地址会得到不同 Flow 但相同 reference（rubric 明确不计分）。
- 若要更贴近 skill 推荐形态，可参照 skill `patterns.md#partial-join-and-reset` 用 Join `forBranches(round, 2)`，以及 first-win 模式由 winner 自己 `cancel_sibling_step`，可省去收集者 Step 的额外调度。

rubric: 10/10
