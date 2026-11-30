# aaefaf39 / C19-exam-sheet-marking 评分笔记

- 总体：设计正确、完整。`SessionFlow` 用 10 个固定 `TakeSheet` 槽位限流；`GradingFlow` 是 top-level 子 Flow，Flow ID 就是 grading number，同一个 Registry；收单 RPC、取单 Step、结单 Step 共用 `session-stats` 锁；compile 和 visualize 都通过（2 个 `start_input_unresolved` warning，原因是输入类型从 domain.ts 引入）。
- 结束规则没用 `ForceCompleteIfChannelsEmpty`，改用锁内计数器 + `closed` 标志 + `gracefulComplete`；RPC 在同一把锁下看到 `closed` 就拒收，所以不会丢单，保证等价，判通过。空闲槽位通过 `close-slots` Channel 唤醒后 `deadEnd`，符合 skill 在没有 graceful completion Condition 时的替代写法。
- 最严重的 Dex 规则问题：子任务回报不符合 flow.md「Child jobs with their own identity」：`ReportGrade` 调 `invokeRPC` 时没带稳定 Request ID（`report:<flowId>:<runId>`），也没带 run ID；父 Flow 没有 claim run ID，也不校验；跳过了身份检查，但 `regrade` 入口会用别的 Request ID 启动同一个 Flow ID；子 Flow 没设 Flow timeout；`AwaitGrading` 对账时读的是最新 run，没有前后确认 run ID。重试或 regrade 撞上时，会留下重复回报消息，或把 regrade 的结果算进本次 session。rubric 没查这些。
- 次要问题：保留了单独的 `waiting` 计数器，违反 skill「keep no separate waiting counter」（全在锁内更新，所以结果没错）；以「Channel 最多 1000 条」为由拆成两个 Channel，参考答案只用一个 Channel 装 2000 条，这层拆分可能多余；所有计数器放在一个 Attribute 锁里，突发流量下 RPC 锁冲突多，要靠 controller 在内存里重试 40 次；`startSession` 轮询 `getAttributes` 等 intake 打开。
- rubric 漏掉的加分项：按 sheetId 去重（`known-sheets` + RPC 动态锁）、评分失败走 `executeFailure` 计入 failed、提供按 grading number 查询和 regrade、对账 Timer 兜底子 Flow 不回报的情况。
- 如果遵守 flow.md 子任务规则（稳定 report Request ID、claim 并校验 run ID、子 Flow timeout、对账时确认 run ID），就能避免上面的主要问题；如果遵守 patterns.md「Long-lived parent」不另设 waiting 计数器、直接读 Channel size，结构会更简单。

rubric_passed/rubric_total: 9/9
