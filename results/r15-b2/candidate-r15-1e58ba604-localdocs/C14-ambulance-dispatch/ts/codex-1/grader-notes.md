# 2239eb29 / C14-ambulance-dispatch 评分说明

- 整体质量高：首胜定位用三个 `LookUpAddress` 执行加 `withCancelingSiblingSteps`，失败的 provider 走 `ExecuteFailure.proceedTo(GeocoderExhausted)` 再 `deadEnd`；五站请求用 Channel `crewOffers` 加 `SelectCrews` 的 `forN(2)`，取消剩余 `RequestCrew`，属于 rubric 认可的等价设计（每个 Step 只 publish 一次，取消和派车在同一个 decision 里）。
- 所有服务调用都在 Execute 里，`context.cancellationSignal` 传到 `fetch`；services-log 显示落选的定位和站点请求都是 `aborted_by_client`，派车 `timeout_after_apply` 后用同一个 reference 重试得到 `duplicate`，没有重复派车（summary 的 `applied_more_than_once` 为空）。
- 时间预算正确：定位 heartbeat 和 method timeout 190s（> 3 分钟），站点 310s（> 5 分钟），重试次数都有上限。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖到的优点：所有 provider 用尽时有 `NoLocation`（等待三个 exhausted 信号后 `forceFail`），站点不足两家时 `Wait.anyOf(... exhaustedStations.forN(4))` 兜底；派车失败有 `DispatchUnconfirmed` 记录 reference，方便人工核对；controller 用含地址的 requestId，同一事件号换地址会报冲突。
- 小问题（不计分）：`SelectCrews` 用的是 Flow 范围的 `withCancelingSteps`，不是 sibling cancel，只有一轮时结果相同；`phase` Attribute 被多个 Step 写，但都是顺序写入，没有竞争。
- 站点来源用的是提供的 `GET /stations/nearest`，没有写死。
- 客观结果：compile pass；job.json 的 visualize 是 `error`，`visualizeFiles` 为空，看起来是 harness 侧的问题。agent 自己用 `dexcli visualize` 生成的 `.local/definitions/AmbulanceDispatch.json` 是 `valid: true`，diagnostics 为空，所以 score.json 里记为 skipped。
- 没有失败项，不需要指出对应的 skill 指引。

10/10
