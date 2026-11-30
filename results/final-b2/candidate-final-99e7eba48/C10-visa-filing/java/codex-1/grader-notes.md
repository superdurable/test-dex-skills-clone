# a1ffcd1f grader notes (Java)

- 整体质量中等：代码极度压缩（一行多语句），但主体设计正确：提交 + ExecuteFailure、轮询 Step 与 AnyOf(Channel, 3 天 Timer) watchdog 并行、14 天 handler。
- 非常规设计：轮询 Execute 通过 `client.invokeRPC` 调用本 Flow 的 RPC 提交 check-status（setter 注入 `setClient`），每次查询都发一次 RPC。
- 最严重的问题：timeout handler `goTo(Expire)` 后 `gracefulComplete`，不取消其他 Step。审批通过后未选时段的申请到 14 天时只会改状态、不会关闭，`AwaitPickup` 永远等待。
- watchdog 在 `hasTimerFired()` 时直接记录 overdue，不读 check-status。Timer 与已发布的结果同时到达时，会把已完成的检查记成 overdue（1ba475a2 处理了这种情况）。
- 轮询调用没有单次超时（README 自己也承认）。item 3 只看心跳，超时缺失记在 item 2。
- 失败项原因：
  - item 2: `agent-slip` — java/primitives.md:534-536 "it calls the provider with its own timeout"；core/patterns.md:335。
  - item 4: `agent-slip` — core/patterns.md:319 "the watchdog reads the status under that lock and declares the work overdue only while it is still unfinished."
  - item 8: `agent-slip` — core/flow.md:157 "GracefulComplete, or a GoTo to a Step that completes gracefully, waits until every other active Step ends."

rubric: 8/11
