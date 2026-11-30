# C8 dfd3ca9d 评分说明

- 总体质量高：一个 `ParkingSyncFlow` 对应一个协议，`awaitNextExport` 用 `AnyOf(TriggerNow, SkipNext, Timer(6h))` 加 `GoToMany` 保持节奏，`bookExport` 用 `<flowID>/export-<slot>` 作为 ledger reference，重试 3 次、`TotalDuration` 9h、`ExecuteFailure` 路由到 `recordFailedExport` 记录原因。
- 人工恢复用一个按 slot 分键的 ChannelMap（payload 为 retry/skip），等价于 `AnyOf(retry, skip)`；决策 RPC 在 controller 传入的 exact AttributeMap instance lock + load 下检查 `failed` 并改状态、发布，同一 commit 内完成，保证每次失败只接受一个决策。
- 完成方式：每个分支都用 `GracefulComplete`（包括非最后一次 export），依据 server 文档 "Completion requests"，请求在没有 active Step 前不阻止新 Step，因此调度分支继续、待决策的失败 export 也会延迟完成，语义正确但写法不常见。
- 没有发现严重的 Dex 规则违规。`dexcli visualize` 报 `lock_requirement_not_declared`（`export-records`）：同一 slot 的写入由决策 Channel 因果排序，RPC 持锁，实际无竞态，但没有声明锁要求，审阅者需要靠推理确认。
- rubric 未覆盖的风险：`bookExport` 把单次 attempt 拆成 sum 1h、book 55min 两个内部超时；如果某次合法 export 的汇总阶段超过 1 小时（总时长仍在 2 小时内），会被误判失败并消耗重试次数，和 "an export can take up to 2 hours" 不完全一致。
- rubric 未覆盖的其他点：`TriggerExportNow`/`SkipNextExport` 用未加锁的 `SlotsIssued` 快照判断是否还有 slot，最后一个 slot 发出后可能留下无人消费的消息（属于不计分的可接受情况）；状态 RPC 每次加载整个 AttributeMap，360 条可以接受。
- 改进建议：按 skill 的 Step options 指引把超时设成覆盖整个 2 小时 export，而不是拆分固定的内部超时；按 visualize 提示声明 `WritesRequireAttributeLock` 或在 README 中说明理由（README 已说明）。
- rubric_passed/rubric_total = 12/12
