# c98525a6 / C2-stock-transfer 评分笔记

- 总体质量：较好。四个阶段各自一个 Step，每个阶段 `RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(BeginReversal)`；reference 为 `{flow_id}:{stage}` 与 `{flow_id}:{stage}:reverse`，稳定且互不相同；`transfer-progress` Attribute 区分 in_progress/completed/refused/failed；controller 用 transfer ID 作 Flow ID 启动并读同一 Attribute。compile 和 visualize 均 pass；services-summary 显示 `applied_more_than_once` 与 `several_references` 为空。
- 最严重的 Dex 规则问题（item 13）：手写的业务 deadline 基于 Worker 本地时钟。`enter_stage` 在上一个 Step 里写 `STAGE_DEADLINE=time.time()+1h`（transfer.py:95）；`Warehouse._request` 用 `asyncio.timeout(min(10, deadline-now))` 在 deadline 处截断正在运行的 attempt（warehouse.py:20-23）；`require_open_stage` 用 `retry_after(3601)` 强制耗尽重试（transfer.py:98-104）。这与 retry total duration 重复，而且会丢弃 retry budget 本来允许的结果。
- 回滚 Step 也是同样的问题：`ReverseTransfer.execute` 捕获 HTTP 错误后 `go_to` 自己循环，是否继续由 `time.time() < input.deadline` 决定（transfer.py:262-263）；deadline 取自 `BeginReversal` 的 `time.time()`（transfer.py:226）。因此 1 天的 `RetryPolicy` 基本不起作用，真正的 1 天预算是 Step 代码里的时钟判断。WaitFor 里的 Timer 时长也由时钟算出（transfer.py:249），只是轮次间隔，不推迟 deadline，属于结果等价，记录在此。
- rubric 没覆盖的点（好）：回滚包含失败阶段本身，能覆盖 `timeout_after_apply` 已生效的情况；`StockCheckFailed` 把库存查询失败与 refused 分开；start 带 `request_id` 和 `ignore_already_started`。
- rubric 没覆盖的点（坏）：回滚某一项失败时会跳过它，继续撤销更早的阶段，之后再重试，所以严格的逆序只在第一轮成立（最终库存一样，item 5 按通过计）；多出一个 `stage-deadline` Attribute，只为支撑手写 deadline。
- 能避免失败的 skill 指引：`references/core/step.md` Time bounds 一节（"keep trying for up to X" 就是 retry total duration 加 Execute failure route，"the Step needs no deadline guard of its own"；单次调用超时用 `context.deadline` 来定）；SKILL.md 中 TotalDuration "never stops a running attempt"，以及 CHANGELOG 里列出的反模式"手写 deadline 重复 method timeout 或 retry total duration"。回滚 Step 应该让 Execute 抛错交给 1 天的 retry policy，而不是自己按时钟循环。

13/14
