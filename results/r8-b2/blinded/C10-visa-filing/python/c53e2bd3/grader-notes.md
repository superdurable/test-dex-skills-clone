# C10-visa-filing / c53e2bd3 评分笔记

- 整体质量较好：编译和 `dexcli visualize` 都通过。提交用 `context.flow_id` 作为幂等 reference，配 5 次重试和 `ExecuteFailure` 恢复路由。polling 用 WaitFor Timer 形态，"未就绪"走正常分支。14 天用 Flow timeout 加 handler policy，handler 里取消活动 Step，再撤回 case、通知旅客。
- 最严重的 Dex 规则问题（item 4）：3 天期限 `check_due_at` 由 Step 代码用 Worker 时钟算出（`visa_flow.py:103`），在 polling 循环里检查（`visa_flow.py:132-148`），没有独立的 watchdog Timer。这违反 skills 的 "The Step code never computes a deadline" 和 "A hard deadline uses the Flow timeout or a watchdog Timer"。
- item 2 失败：`execute` 是同步 `def`，`lookup_check` 是阻塞调用，fake 也没保留真实 client 需要的 timeout 参数（`visa_services.py:39`）。Dex 结束 attempt 后，这个调用仍占着 Worker slot。另外 controller 用的是 `AsyncWorker`，同步 handler 还可能阻塞事件循环。
- 实时状态没用 Stream，改用 revision Attribute 加 `AttributeMap` 记录每次变化，再用 `wait_for_attribute_match` 逐个回放。这是 skills 文档里的 Responsive Attribute match 模式，而且补上了 "watermark 会跳过中间值" 的缺口，保证等同或更强，所以 item 6 和 item 9 判通过。
- rubric 没覆盖的问题：
  - 坏的方面：polling Step 用默认重试策略，没有 execute failure 路由。门户长时间不可用时 Step 会耗尽重试，Flow 直接失败，没有业务状态。
  - 坏的方面：各 Step 里都有 `deadline_passed()`，用 Worker 时钟判断 14 天并 `dead_end`，和 Flow timeout 重复。因为 DeadEnd 不会关闭 Flow，所以无害，但属于多余的手写期限。
  - 坏的方面：check overdue 之后继续 polling。这是设计选择，README 有说明。
  - 好的方面：pickup RPC 校验旅客身份和阶段，重复提交按幂等处理。
- 照着哪条 skill 能避免失败：
  - item 4：遵循 core/patterns.md 的 watchdog 指导（"A business deadline ... is a watchdog: a waiting Step that races its Timer"，并与记录结果的 Step 共用 Attribute lock）。
  - item 2：遵循 core/step.md:157 和 python/patterns.md:117-126（"give a blocking call that cannot observe cancellation its own timeout"，优先用 await 的异步 provider 调用）。

rubric_passed/rubric_total: 9/11
