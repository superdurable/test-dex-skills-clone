# C19 49d65dd0 评分笔记

- 总体质量高：长生命周期 session Flow + 顶层 `SheetGradingFlow`（Flow ID = grading number），10 个 `AwaitSheet` 槽位，`session-state` 单一 Attribute 锁串行化 RPC 准入与结束判断；编译和 `dexcli visualize` 均通过（仅 start_input_unresolved 警告）。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是用锁内的 waiting/grading 计数器 + `forceComplete`（`MarkingSessionFlow.java:353`）。因为每次 publish（`OpenSession`、`admitSheet`）都在同一把锁下同步更新计数器，且已被 `forOne` 消费但未执行的 sheet 仍计入 waiting，保证等价，判通过。
- 2,000 上限用锁内预留计数器（硬上限），并拆成 4 个 ChannelMap lane，避开默认 1,000 条/Channel 限制；最小 lane 选择保证单 lane 不超过约 501。
- 空的首批在 `OpenSession` 锁内直接结束；开放前的 RPC 返回 `NOT_READY`，符合 skill 的 intake gate 骨架。
- 最严重的 Dex 规则问题（轻微，未计分）：`ReportToSession` 调用 `reportGrading` 时没有传稳定 Request ID（skill `core/flow.md` Child jobs 要求 `report:<child Flow ID>:<run ID>`，`core/rpc.md` request ID 规则）；重复上报只会在 `grading-reports` 留下一条无人消费的消息，不影响计数。
- `StartGrading` 捕获 `FlowAlreadyStartedException` 后直接认定是自己的 run，未做业务身份校验；按 rubric 的 run tie 豁免不计分。
- 次要：Client 通过 `Supplier` + 数组 holder 注入 Flow，属于启动顺序上的变通，不违反 Dex 应用规则。
- rubric 未覆盖的优点：grading Flow 有 Flow timeout（6h）长于重试预算（4h），父 Flow 用 reconcile Timer 读子 Flow 终态兜底；锁内 Step 不做外部调用，外部调用（startFlow、describeFlow）放在无锁 Step，符合 `core/attribute.md` 锁规则。
- rubric 未覆盖的不足：`RecordStartFailure` 在启动重试耗尽后把 sheet 记为 failed，但子 Flow 可能其实已启动，可能出现计数与实际 grading 不一致（边缘情况）。

rubric_passed/rubric_total: 9/9
