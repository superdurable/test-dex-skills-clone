# 6eadbe57 / C4-budget-revision 评分笔记

- 整体质量高：结构与参考设计几乎一致。单 token Channel 临界区。OpenRound 发布 token 后 go_to_many 分叉。EnterSection 用 `ForOne` 做 handoff，不做受保护工作。OpenDraft/ComputeFigures/SaveSheet 三个 Step 各自 2 次重试，exhaustion 都路由到 `ReleaseAsFailed`，它释放 token。obsolete 时在同一 Execute 释放 token 并 `dead_end`。CollectReport 用 `OUTCOMES.for_n(count)` join，结果写成完成输出和 Attribute。compile 与 visualize 均 pass。
- 唯一失分（rubric 7）：`started_at` 在 CheckApproval 通过时记录（`flow.py:112`），而不是在进入临界区之后（OpenDraft 或 ComputeFigures）。并发时，报告里的"开始应用时间"包含了排队等 token 的时间，不是真正开始应用的时间。README 把"started = approval check passed"列为假设。这是业务语义错误，不违反 Dex 规则。
- 最严重的 Dex 规则问题：无实质违规。
- rubric 未覆盖（偏好的）：审批被拒也记为 failed，不卡 join；`CheckApproval` 失败走单独的 `RecordFailure`，不碰 token；`input == 0` 时用 `Wait.skip_immediately()` 处理空轮次；每个 Step 都把 heartbeat timeout 设为与 method timeout 相同，并显式设置 total_duration，符合 SKILL.md "Long-running Steps set their time budget"。
- rubric 未覆盖（次要问题）：`request_id=f"start-{round_id}"` 只由 Flow ID 派生，不由完整的启动请求派生，不符合 patterns.md "Root Flow admission" 中"Request ID derived from the complete start request"的要求。`Adjustment` 定义在另一个文件里，所以 visualize 报 `start_input_unresolved` warning，Start 输入不能驱动表单。没有 pyproject.toml 或 requirements.txt 来固定 SDK 版本。
- 可避免失分的 skill 指引：patterns.md 的 Critical section 写明 handoff 之后的 Step 才是受保护工作。开始时间应在临界区的第一个 Step（OpenDraft 或 ComputeFigures）里取，即按参考设计"start time is taken when the section starts"。

rubric_passed/rubric_total: 13/14
