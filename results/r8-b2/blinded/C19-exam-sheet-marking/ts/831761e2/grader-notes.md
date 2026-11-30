# C19 831761e2 评分备注

- 整体质量高：选了 skill 的 "Top-level child Flows" 方案（`SheetGradingFlow` 以 grading number 为 Flow ID，由 `StartGrading` 通过 Client 启动，子 Flow 通过 `reportSheet` RPC 回报，加 5 分钟 reconcile Timer），10 个 `TakeSheet` 槽位，一个 `session-counts` 锁串起 admission、取单、完成和结束；compile 和 visualize 都通过。
- 结束规则没用 `ForceCompleteIfChannelsEmpty`，改用锁内的 `pending`（等待+评分中）计数加 `closed` 标志，`submitSheet` 持同一把锁；能保证结束那一刻被接受的 sheet 一定先被计入、被评分，等价通过。空首批也因 `pending` 包含首个 Step 之前 RPC 接受的 sheet 而不会丢。
- 最严重的 Dex 规则问题（轻微）：启动子 Flow 时没有设置 Flow timeout（`src/marking-session-flow.ts:186-196`），违反 flow.md "Give every child its own Flow timeout"；子 Flow 卡住时只能靠 reconcile 看到 running，槽位一直被占。
- 其他小问题：`ReportResult` 调用 `reportSheet` 没带稳定 Request ID（skill 要求 `report:<child Flow ID>`）；reconcile 先读 Attribute 再读 DescribeFlow，顺序与 skill 相反；`StartGrading` 重试耗尽后算 failed，但若某次 start 已被接受，子 Flow 会在槽位外运行，可能超过 10 个上限；`regrade` 在 session 进行中也会绕过 10 个上限。
- 等待数由 `pending - grading` 推出而非 Channel size，结果精确，rubric 第 7 项按等价机制通过。
- 4 个 shard 的 ChannelMap 基于 "每个 Channel 最多 1,000 条" 的说法，增加了复杂度，但 AnyOf 只消费胜出分支，正确性不受影响。
- rubric 漏看的点：子 Flow 的 Flow timeout、回报 Request ID、regrade 与并发上限的关系、`ClientHolder` 的后置 setter（仓库 DI 规则，skill 未禁止）。
- 若遵循 flow.md "Child jobs with their own identity" 的 timeout 和 Request ID 条目，即可避免上述两个规则问题。

9/9
