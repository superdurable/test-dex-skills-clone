# 5512238d C14-ambulance-dispatch 评分说明

- 总体质量高：调用真实的 provided services（三家 geocoding、`/stations/nearest`、rostering、dispatch），没有自写 stand-in；cancellation 用 `context.cancellationSignal` 加 `AbortSignal.timeout` 传给 `fetch`，日志里 3 个 rostering 请求 `aborted_by_client`，dispatch 在 `timeout_after_apply` 后重试为 `duplicate`，每个 crew 只派一次。
- 设计选择：两处 first-win 和 partial join 都用 Channel 加消费 Step（`AwaitLocation` `forOne`、`AwaitCrews` `forN(2)`）再 `withCancelingSteps`，而不是 winner 自己 cancel 或 `Join.forBranches`。第 4 项明确允许这种等价写法；第 1、3 项按评分规则 2 判为同等保证（多一跳 Step 调度延迟，不丢不重）。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，9 个 Step 都缺 `dex:group` 和 `dex:explanation` 指令（18 个 error）。rubric 没有对此打分。skill `references/core/cli.md` 和 `references/typescript/typescript.md` 要求每个本地 Step 带这两条指令，照做即可避免。
- rubric 未覆盖的问题：README 写 "Crew requests retry indefinitely"，但代码里 `RequestCrew` 的 `executeRetry` 没设 `totalDurationMs`，SDK 默认 4 小时，实际有界，文档与代码不一致。
- rubric 未覆盖：全部 provider 失败时 `forceFail`，dispatch 用尽重试后转 `DispatchFailed` 再 `forceFail`（属于不评分的备选）；Flow ID 只取 incident number，同号不同地址会被 `ignoreAlreadyStarted` 吞掉（题目未说明，不评分）。
- rubric 未覆盖的优点：`status` 和 `failed-providers`、`crew-offers` Attribute 方便调度员查看进度；station 列表来自目录服务而非硬编码。
- 本 run 的日志中 loser lookup 比 winner 只晚 90ms 结束，所以没有 lookup 的 `aborted_by_client` 证据；代码已把 signal 传给 HTTP 调用，按 rubric 足够。

10/10
