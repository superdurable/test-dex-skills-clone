# 71a8b429 / C19-exam-sheet-marking 评分说明

- 整体质量高：`MarkingSessionFlow` 用 10 个 `HandleRequest` worker 加一个 `COUNTS` Attribute 锁，RPC `submit_sheets`、`OpenSession`、`HandleRequest`、`RecordGrading` 共用这把锁，接收和结束的判断是原子的；结束用 `force_complete_if_channels_empty`（两个 lane，fallback `HandleRequest`）。
- 评分工作是独立的 top-level `SheetGradingFlow`（Flow ID = grading number），按 `flow.md` 的 "Child jobs with their own identity" 模式启动：稳定的 Request ID、`DISALLOW`、Flow timeout，用 report RPC 加 ChannelMap、再加一个 60 s Timer 读 job 状态做 reconcile，结果是 durable 收到的。
- 等待上限 2,000 拆成两个按大小平衡的 Channel（`LaneWriter`），符合默认 `limits.maxChannelMessages` 1,000。
- 最严重的 Dex 规则问题（轻微）：`StartGrading`、`AwaitGrading`、`ReportToSession` 的 Client 和 Flow 引用是构造后通过 `wire_client` 和 `build_flows` 赋值的可变字段（flows.py:207-208,291-292,479-482），没有按 `application.md` 的 "Inject dependencies through constructors" 做（可用 Client provider 构造注入）。
- 空的首批：`OpenSession` 在锁内看计数为 0 时直接 `force_complete`（flows.py:261-262），没用 `force_complete_if_channels_empty`；因为 RPC 在同一把锁下累加 `accepted`，不会丢 sheet，所以判 pass，但用 channel-empty 条件的写法更稳妥。
- waiting 数由计数推算，没有用 read-only RPC 读 Channel size；worker 已取走 sheet、Execute 还没跑时会略微多算，但上限只会更保守，判为等价方案。
- `dexcli visualize` 的 `locked_method_external_call` 警告把 `lane.size`、`lane.results`（Context 的 Channel 操作）当成外部调用，属于误报；`lock_requirement_not_declared` 可以通过给 `COUNTS` 声明 `writes_require_lock` 消掉。
- rubric 没覆盖到的好处：失败的评分计入 `failed` 并释放 slot；regrade 走 `ALLOW_IF_NOT_RUNNING` 加新的 Request ID，且不回报 session；报告按 run ID 比对。不足：Timer reconcile 之后，迟到的 report 会留在 `REPORTS` 里没人消费（不影响结束）。
- 如果遵守 `core/application.md` 和 `core/flow.md` 伪代码里 "Client injected through the Flow constructor" 那条，就不会出现构造后再接线的问题。

rubric_passed/rubric_total: 9/9
