# 260ab8db (Go) grader notes

- 整体质量高：每个 meter 一个 Flow（`meter-<id>`），start reading 直接进 `addReadingToConsumption`，后续 reading 经 `PendingReadings` 由唯一消费者 `awaitNextReading` ForOne 按序取出；处理完用 `ForceCompleteIfChannelsEmpty` 加 fallback 收尾。
- Controller 完全符合 Root Flow admission：先 RPC，not running 时用 `IDReuseAllowIfNotRunning` + 由 reading 派生的 RequestID + IgnoreError 启动，AlreadyStarted 时退避后重试 RPC。
- 去重双保险：consumption reference `meterID/sequence`，以及 `RecentHandledSequences`（有上限 1000）跳过重复。
- 超出要求的设计：Execute 重试耗尽后进入 `awaitFailedReadingDecision` 等待运营人员 retry/skip（带 Action）。代价是失败的 meter 的 run 会一直开着等人工决定，没有超时；这与"安静 meter 不留任何东西"有一点张力，但只在失败时发生，rubric 未覆盖，不扣分。
- `awaitFailedReadingDecision.WaitFor` 里写 Attribute `ReadingStatus`，写法少见但不违反 rubric。
- 未发现 Dex 规则违规。
- rubric 未覆盖：RPC `GetMeterProgress` 用 `LoadChannels` 读等待数量，是只读的，正确。
- 无失败项。

8/8
