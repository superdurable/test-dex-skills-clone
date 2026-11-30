# ed33a226 (Java) grader notes

- 总体质量高：选了顶层 grading Flow（Flow ID = grading number）+ 单一调度 Step（DispatchAndCollect）的设计，限 10、2,000 上限、原子结束规则都成立。
- 2,000 上限用 accepted-count 锁 + accepted - dispatched 计算，RPC 与首个 Step 共享锁，严格不超限；锁冲突映射为 "send again later"。
- 结束：单一写者循环 Step 无并发写，等价于 Attribute 锁；forceCompleteIfChannelsEmpty 同时检查 sheet-queue 和 grade-reports。
- 评分失败通过 onExecuteFailureProceedTo 走 MarkSheetUngradable 并上报，槽位不会泄漏。
- 残余风险（rubric 未覆盖）：没有 core/flow.md:91 骨架里的 reconcile Timer；若子 Flow 被外部 stop 或上报 Step 重试耗尽（2h），槽位永久占用、session 不会结束。
- DexGateway.bind 是构造后注入（Dex 仓库 DI 规则不允许），不在 rubric 内。
- 没有失败项。
- rubric_passed/rubric_total: 9/9
