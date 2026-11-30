# 8023ef70 (Python) grader notes

- 整体质量高：HomeVisitFlow 是独立顶层 Flow，申请在 execute 里用 Client 启动；结果经 record_visit_outcome RPC 写回，另有每天一次的 reconcile Timer 读 visit 状态兜底（visit team 停掉或报告丢失时不会卡住）。
- 撤回：withdraw RPC 持 status 锁，先置 withdrawn，再按阶段发到 visit 或 review 撤回 Channel；每个 Step 的 execute 先查 status，所以 Timer 在 canonical 顺序上赢了 AnyOf 也不影响撤回优先。决定已被 Step 消费前到达的撤回仍然胜出，决定之后的撤回 no_change。
- StopHomeVisit 用 Client stop_flow，NotActive/NotFound/Closing 视为已结束，只在确实停掉时写 stopped-visit。
- 21 天上限是并行的 VisitDeadline Step（Timer + with_canceling_steps），没有用 Flow timeout；按等价机制判通过（partner 启动同样生效）。
- rubric 未覆盖的问题：AwaitVisitResult 在 execute 里 asyncio.sleep 轮询最长 22 天（靠 heartbeat 与长 execute timeout），更合适的是 Timer 等待再查；VISIT_STOP_OUTCOME 等辅助 Attribute 稍多但无害。
- 无失败项。
- 14/14
