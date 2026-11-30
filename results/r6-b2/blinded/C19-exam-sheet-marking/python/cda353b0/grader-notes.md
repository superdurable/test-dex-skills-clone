# C19 cda353b0 评分笔记

- 总体：设计正确，走的是 skill 的 "top-level child Flow" 路线：会话用单个循环 Step `RunSession` 做调度，按 `in_flight < 10` 决定要不要等 `SHEETS.for_one()`。子 Flow `SheetGradingFlow` 用稳定的 Flow ID 和 Request ID 启动，结果通过 `record_sheet_outcome` RPC 发到 `OUTCOMES` Channel，durable 地回到会话。结束条件用 `force_complete_if_channels_empty(SHEETS, OUTCOMES)`，并发 send 用 `ACCEPTED` 锁串行化。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：子 Flow 的 `ReportGradingDone`/`ReportGradingFailed` 只重试 `maximum_attempts=10`（grading_flow.py:36,56）。会话的 Worker 长时间不可用时，重试会耗尽，子 Flow 失败、不再汇报；会话也没有对账 Timer（flow.md "Child jobs with their own identity" 要求失败时路由汇报，或者保留 reconcile Timer），`in_flight` 永远不归零，会话永不结束。子 Flow 也没有设 Flow timeout（同一节要求每个 child 都有自己的 Flow timeout）。
- rubric 漏掉的缺陷：`STATUS.set("ENDED")` 写在 `force_complete_if_channels_empty` 之前（session_flow.py:91）。走 fallback 时，会话还在运行，状态已经显示 ENDED，而且之后不会改回 OPEN，所以 `get_counts().status` 会误导人（demo 的 `wait_ended` 也可能提前退出）。按 step.md 的 ForceCompleteIfChannelsEmpty 规则，只有决定真正完成时才能写结束状态，或者 fallback 时把状态恢复。
- rubric 漏掉的优点：做了 station 重发去重（`SEEN` AttributeMap 加 per-key RPC 锁）和汇报去重（`RECORDED`）；评分失败用 `on_execute_failure_proceed_to` 路由到 `ReportGradingFailed`，单独计入 `failed`，失败的 sheet 也会释放名额；`get_grading` 可以按 grading number 查询。
- 和参考答案的差异：waiting 用 `accepted - dispatched` 计算，没有读 Channel size；但计数器都是单写者，口径保守，不影响上限。另外 `Gateway.bind` 是构造后再绑定 Client 的写法，flow.md 推荐 Client 通过构造注入（late-bound 可以接受），只是风格问题。
- 建议：按 flow.md "Child jobs with their own identity" 给子 Flow 设 Flow timeout，并在会话里加 reconcile Timer（或者让汇报 Step 无限重试），就能避免会话卡死；按 step.md 的 close 规则只在真正完成时写 ENDED。

rubric_passed/rubric_total = 9/9
