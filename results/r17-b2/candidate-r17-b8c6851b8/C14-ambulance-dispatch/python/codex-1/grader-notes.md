# C14 c8e59e9d 评分说明

- 整体质量高：一个 `AmbulanceDispatch` Flow，用 `go_to_many` 起三个 `LocateAddress` 和五个 `RequestCrew`，结果经 Channel（`located`、`offered`）汇到等待 Step（`SelectLocation`、`SelectCrews`），由等待 Step 在同一个 decision 里写 Attribute、`with_canceling_sibling_steps` 取消其余请求并前进。
- 机制与参考不同（Channel 汇聚而非 winner 自己 cancel / Join `forBranches`），但保证相同：只有选中的结果被记录，取消和前进在一次提交中，不会重复计数。services-log 中落选的 locate 和 request_crew 都是 `aborted_by_client`，说明 async 取消真正关闭了 HTTP 请求。
- 时间预算正确：lookup 195s、station 315s 的 method 和 heartbeat timeout 都覆盖了 3/5 分钟的调用，httpx 另设 185s/305s 客户端超时；重试都有上限。
- dispatch 用 `incident_number + crew_id` 的 sha256 作为 reference，日志里 `timeout_after_apply` 后重试得到 `duplicate`，没有重复派车。
- 站点来自 `/stations/nearest`，没有写死列表。
- 未发现严重的 Dex 规则违例。
- rubric 未覆盖的点（好）：`DispatchCrew` 失败路由到 `RecordDispatchUnconfirmed`，`FinishDispatch` 明确标出"可能已派出但未确认"；全部 provider 失败、站点目录失败都显式 `force_fail` 并写 `issue`。
- rubric 未覆盖的点（小问题）：`SelectCrews` 用 `any_of(OFFERED.for_n(2), STATION_EXHAUSTED.for_n(4))`，若 4 站重试耗尽而只有 1 个 offer，会直接 force_fail，不会派出那一个已应答的 crew；业务上"站点不会拒绝"，属于基础设施边界情况，未计分。
- Location 的 provider 作为 `LOCATION` 的字段而非独立 Attribute，可读性足够，按通过处理。
- 若干 dispatch 与 phase 写在多个 Step 里，状态较分散，但不影响正确性。
- 无失败项，无需对应的 skill 指引补救。

10/10
