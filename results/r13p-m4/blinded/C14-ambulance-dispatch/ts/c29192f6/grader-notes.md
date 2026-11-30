# c29192f6 / C14-ambulance-dispatch 评分说明

- 整体质量高：TypeScript，调用了提供的四个服务（未写 stand-in），站点来自 `GET /stations/nearest`（未硬编码）；所有 HTTP 调用都传入 `context.cancellationSignal` 并叠加 `AbortSignal.timeout`，日志显示落选的 geocoding 和 crew request 都是 `aborted_by_client`，`services-summary.json` 无重复 apply。
- 设计没有用 Join（`forBranches`/`endBranch`），而是 rubric 允许的等价 Channel 形态：分支 Step 各 publish 一次后 `deadEnd`，由 `SelectLocation` / `SelectCrews` 等待第一个或前两个结果，并在同一个 decision 里 `withCancelingSiblingSteps` 取消其余分支。第 1 项按评分规则 2 判为等价通过：取消比 reference 晚一个 decision，但持久性和无重复效果的保证相同。
- 失败路由完整：`LocateAddress` 3 次重试后进入 `GeocoderExhausted`，`RequestCrew` 2 次重试后进入 `RosteringExhausted`，`DispatchCrew` 8 次重试后进入 `DispatchUnconfirmed`，都只结束本分支；全部失败时 `forceFail` 并写 `problem`（不评分）。
- heartbeat timeout 和 method timeout 都覆盖了调用时长（190s > 3m，310s > 5m）；目录和 dispatch 调用都是秒级，用默认 heartbeat 没问题。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的问题：`RequestCrew` 在 305s 的客户端超时或连接错误后会重试，但 rostering 是没有 reference 的 effect 调用，重试可能在同一站点再占用一名 crew（这个服务关闭连接即撤回请求，所以风险较小）。另外 `phase`、`problem` 这些额外的 Attribute 对调度员可见，是加分项。
- objective：compile pass；harness 的 visualize 结果是 `error`（`visualizeFiles` 为空，`node_modules` 已被清理，没办法重跑），记为 skipped。agent 自己在 `.local/definitions/ambulance-dispatch.json` 里的 visualize 输出 `valid: true`，`diagnostics` 为空。
- 没有失败项，不需要补充 skill 指引。

10/10
