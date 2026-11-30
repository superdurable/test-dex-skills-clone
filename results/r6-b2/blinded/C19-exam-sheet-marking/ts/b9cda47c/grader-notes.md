# C19 b9cda47c 评分笔记

- 整体质量：较高。采用 skill 推荐的 "top-level child Flow + 报告 RPC -> Channel" 方案（`SheetGradingFlow`，Flow ID `grading-<n>`，stable Request ID、`DISALLOW`、`ignoreAlreadyStarted`），单个 `DispatchSheets` 循环在 `session-state` 锁下统一处理派发、回报和结束；`submitSheet` 持同一把锁，计数与结束判定串行，等价于 `ForceCompleteIfChannelsEmpty` 的原子性。有真实 Dex Server 集成测试（并发上限、2000 上限、结束瞬间不丢件）。
- 最严重的 Dex 规则问题：子 Flow 失败兜底不完整。`ScoreSheet` 失败已路由到 `RecordGradingFailure`，但 `ReportToSession` 重试耗尽或子 Flow 8h 超时都不会回报，父 Flow 也没有 reconcile Timer，`inFlight` 永不清空，session 永不结束（违反 core/flow.md "A child that fails or times out ... route to a recovery Step / timeout handler, or keep the parent's reconcile Timer"）。
- 次要问题：`DispatchSheets` 在持有 `session-state` 锁的 async Execute 里做最多 10 次 `client.startFlow` 网络调用（timeout 120s、重试 1h），违背 "Keep lock scope narrow"；期间站点的 `submitSheet` 全部锁冲突，controller 约 13 秒后把它报成 `full`。
- `dexcli visualize` 失败：`QueueFirstBatch` 在 `forEach` 闭包里 `publish`（dynamic_resource_access），`waitFor` 动态拼 `conditions` 数组（dynamic_wait_condition）。运行时正确，但 FDG 无法生成；rubric 未覆盖此项。
- rubric 未覆盖（好）：失败计数 `failed`、按 grading number 查询结果、重复报告去重（`inFlight.indexOf`）、`ReportToSession` 对已关闭 session 的处理。
- rubric 未覆盖（坏）：waiting 用 Attribute 计数代替 Channel size，依赖所有写入方都守锁约定；本方案中成立，故判通过。报告 RPC 未带 `report:<child Flow ID>` Request ID（靠 `inFlight` 去重弥补）。
- 若遵循 skill：按 core/flow.md 子 Flow 规则加父 Flow reconcile Timer 或子 Flow timeout handler 可消除卡死；按 core/attribute.md "Keep lock scope narrow" 把 startFlow 移到无锁 Step；按 FDG 规则直接调用 Condition 方法、不在闭包里访问资源即可通过 visualize。

rubric_passed/rubric_total: 9/9
