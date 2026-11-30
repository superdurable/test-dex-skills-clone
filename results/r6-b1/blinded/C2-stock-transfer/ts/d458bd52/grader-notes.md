# d458bd52 / C2-stock-transfer 评分说明

- 总体质量高：start Step `CheckStock` 先查库存，四个 stage 各自一个 Step（1 小时 `executeRetry`），失败经 `ExecuteFailure.proceedTo` 路由到与失败点对应的 `Undo*` Step（1 天重试），按逆序撤销；状态 Attribute 用 `InitialAttribute` 在 start 时原子写入 `in progress`。
- 撤销设计比 reference 更精确：每条路由只撤销失败 stage（结果不确定，用原 reference 做 no-op-safe undo）及之前的 stage，不会对从未开始的 stage 调 undo。
- reference 稳定且按操作区分：`${flowId}:${op}` 与 `${flowId}:${op}:undo`（src/transfer.ts:18,20）。
- 已核实 SDK 1.45.16：`proceedTo` 不带 options 时使用 fallback Step 自己的 `getStepOptions`（worker-dispatcher.js:591），所以 `Undo*` 的 1 天重试和嵌套的 `ReversalIncomplete` 路由都生效。
- 最严重的 Dex 规则问题：无。`heartbeatTimeoutMs: 15_000` 未配心跳，但每次外部调用被 10 秒 `AbortSignal.timeout` 限住，undo Step 为 60 秒 / 最多 4 次调用，不会误超时；属可接受的设计。
- rubric 未覆盖、做得好的地方：库存检查本身 1 小时不可用时以 `failed` 结束且无副作用（`CheckUnavailable`）；撤销 1 天仍失败时进入 `ReversalIncomplete` 并在 `detail` 写明需人工介入；controller 用请求哈希做 `requestId` + `ignoreAlreadyStarted` + `DISALLOW`，不同请求复用同一 ID 返回 409。
- rubric 未覆盖、偏弱的地方：README 坦承 check 与 debit 之间存在并发竞态（需要仓库侧预留或原子拒绝），代码未处理，仅文档说明；`status` / `detail` Attribute 名偏通用；代码排版极度压缩，可读性差。
- 没有失败项，不需要指向额外的 skill 指引。

rubric_passed/rubric_total: 14/14
