# 9aad3c9f 评分说明

- 整体质量：visualize 通过，付款、锁、Client API 都是对的。升级逻辑靠墙钟，状态由 controller 写入，代码粗糙：`Decision.request_id` 声明了两次，controller 有重复的行。
- 最严重的 Dex 规则违反：用墙钟定期限。
  - `EscalateClaim.wait_for`（`expense_flow.py:50`）用 `datetime.now()` 算 Timer 时长。
  - RPC（`expense_flow.py:111`）和 controller（`controller.py:69`）也各自按墙钟判断是否已升级。
  - 这违反了 `step.md:28`「WaitFor 保持确定性」，以及 `python/primitives.md:289`「用 `context.flow_started_at`，不用 `datetime.now()`」。
  - 正确做法是 `patterns.md` 的 deferred choice：一个 Step 等待 `AnyOf(Channel, Timer 3 天)`，在 Execute 里检查 Timer。
- 第 10 项不过：初始 STATUS 由 controller 按它自己的 50000 判断写入，`RouteClaim` 还依赖这个值；读状态时 controller 又用墙钟覆盖它。skill 没有规则说「状态由引起变化的 Step 或 RPC 写」，这是 skill 的缺口。
- rubric 没覆盖的问题：被拒绝的 claim 永远不结束。RPC 取消了唯一的 Step，又不返回下一个 Step；按 `step.md:83`，没有活动 Step 的 Flow 会一直开着。
- rubric 没覆盖的问题：Claim 输入要求 `finance_director` 字段，这个字段不在需求里。

rubric_passed/rubric_total: 13/16
