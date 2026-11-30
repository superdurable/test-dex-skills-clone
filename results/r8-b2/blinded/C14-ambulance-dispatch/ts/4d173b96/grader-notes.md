# 4d173b96 / C14-ambulance-dispatch 评分说明

- 整体质量较好：编译和 `dexcli visualize` 都通过。三个 geocoder 用一个 Step type `LookupAddress` 的 `goToMany` 并行查询，有 bounded retry，`ExecuteFailure` 路由到 `GiveUpOnProvider` 后 `deadEnd`。选中一个位置时用 sibling cancel 取消其余查询，并把 `context.cancellationSignal` 传给 provider 调用。
- 五个 station 请求先等两个结果，再在同一个 decision 里 sibling cancel `RequestCrew`，之后不再等剩余结果，也没有 reset。dispatch 的 reference 由 `flowId` 和 `crewId` 生成，重试时不变；fake 也模拟了「已 dispatch 但超时」，重试时由 reference 去重。
- 最严重的 Dex 规则问题：partial join 用普通 Channel（`crewOffers`、`geocoded`）加 waiter Step 手工实现，没有用 Join fork 和 `endBranch`。这违反 `core/channel.md:5` 的「To join parallel branches, use a Join」，所以第 4 项失败。在单 round 下业务行为等价，因此第 1、5 项按「机制不同但保证相同」判为通过。
- 第 10 项失败：额外加的 `WithdrawOtherRequests` 调用 `withdrawCrewRequest(reference)` 访问 station 系统，但没有传 `AbortSignal`，也没有 timeout，违反 `typescript.md:121` 的「Pass context.cancellationSignal to abort-aware APIs」。provider、station 请求和 dispatch 调用都传了 signal，`heartbeatTimeoutMs` 为 5 分钟，覆盖「几分钟」的调用。
- rubric 没覆盖的好处：所有 provider 都失败时 `forceFail`；dispatch 重试耗尽后记录 `unconfirmed` 并让 Flow 失败；controller 用 `requestId` 加 `IdReusePolicy.DISALLOW` 保证启动幂等；显式撤回其余 station 请求。
- rubric 没覆盖的问题：第一个 location 要等 waiter Step 下一个 decision 才 cancel，比 winner 自己 cancel 多一跳延迟，provider 会多计费一小段时间。`incident` Attribute 在 `InitialAttribute` 和 `LocateIncident` 里写了两次，冗余但无害。
- 如果遵循的 skill 指引：`core/channel.md` 第 5 行和 `patterns.md` 的 "Partial join and reset"（用 Join `forBranches(round, 2)` 和 `endBranch`）可以避免第 4 项失败；`typescript/patterns.md` 的 First win 一节（winner 直接返回 `withCancelingSiblingSteps`）可以省掉 waiter；`typescript.md:121` 可以避免第 10 项失败。

8/10
