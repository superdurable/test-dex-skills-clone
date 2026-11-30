# b9b91378 / C8-parking-revenue-sync 评分笔记

- 总体：设计整体正确。一个长期运行的 Flow 对应一个 agreement；用 6h Timer 加 `GoToMany` 保持节奏；ChannelMap 按 export number 寻址；决策 RPC 在 `progress` 锁下认领并发布；`GracefulComplete` 配合 booked+skipped 计数收尾；reference 用 `FlowID/export-n`，确实调用了提供的服务（日志里没有重复 apply）。
- 最严重的 Dex 规则问题：`bookExport` 的 `ExecuteRetry` 没有设置 `TotalDuration`（sync/flow.go:355），用的是 Server 默认的 4h。单次尝试最长 2.5h，两次慢尝试之后就可能拿不到第三次重试，违反了"3 次尝试后才交给 operator"的要求（item 6 fail）。
- 客观检查：compile 通过；visualize 失败，共 21 个 error：`dex:group` 没有用 `name:value` 格式，缺少 `GetDexDisplay`/`GetDexSummary`，`recordBooking.Execute` 把决策藏在 helper `finishOr` 里（`hidden_dex_decision`）。还有一个 warning：`progress` 没有声明 `WritesRequireLock`。rubric 不考这些，但都违反了 FDG 2.0 规则。
- rubric 没覆盖的问题：所有状态（计数、失败列表、每个 export 的结果）都放在同一个 `progress` Attribute 里，每个 writer 都锁整个 Attribute。正确性没问题，但在 360 个 export 的规模下，这个值会越来越大，锁竞争也会集中在一处。参考答案用 AttributeMap 按 export 加锁。
- rubric 没覆盖的问题：`Failed` 里已经被认领（`Decision` 非空）的条目，在 `awaitFailureDecision` 运行之前仍会显示为"等待决策"，只是短暂不准。run-now 和 skip 共用一个 Channel，用 `Kind` 区分，按等价设计给了 pass。
- 客户端超时：HTTP client 的 Timeout 正好是 2h（sync/flow.go:79），和 ledger 的 2h 上限重合，没有留余量（不计分）。ctx 已经传给 `NewRequestWithContext`。
- 可以避免失败的 skill 指导：dex-app-builder SKILL.md 的 Step method defaults（"retry total duration 4 hours"，第 329-330 行）。按这条指导，就会为 3 次、每次 2.5h 的尝试显式设置 `RetryPolicy.TotalDuration`（例如 8h）。按 FDG 2.0 directive 规则写 `dex:group name:"..."`，并实现 `GetDexSummary`/`GetDexDisplay`，就能通过 visualize。
- 11/12
