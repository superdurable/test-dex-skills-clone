# C7-adoption-withdrawal / 6ea95304 评分笔记

- 总体：质量较高。HomeVisitFlow 是独立的顶层 Flow，Flow ID 是 visit number，用稳定的 `request_id` 启动，结果通过 `record_visit_result` RPC 发到 Channel 送回，属于 rubric 认可的替代设计。21 天 Flow timeout 由 `start_home_visit` 统一设置，partner 启动也用同一个函数。撤回路径先 `stop_flow` 子 Flow，再关闭申请。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 6 项不通过）：撤回优先靠 `WITHDRAWAL_REQUESTED` Attribute 标志实现，没有看是哪个 Condition 触发。`withdraw_application` 只在 STATUS 已是终态时拒绝（`application_flow.py:337`），不检查 `DECISION_REQUESTED`。`AwaitCounselorDecision.execute` 先检查这个标志（`:263`）。所以顾问的决定 RPC 已经返回 `received`、甚至 wait 已经消费了决定之后，只要 Execute 还没提交，后到的撤回仍会把结果改成 withdrawn。README 也承认了这一点。这违反了"决定之后的撤回不改变任何东西"。
- 对应的 skill 规则：`patterns.md#cancel-with-child-flows` 写明 "A cancel that arrives after the last decision was consumed ... cannot change the outcome"；`dex-app-builder/SKILL.md` 写明 "In Execute, check which Condition fired"。照做的话，应按触发的 Condition 分支，或在 withdraw RPC 里看到 `DECISION_REQUESTED` 就返回 `no_change`。
- rubric 没覆盖的优点：closing Steps 和 RPC 共用 STATUS lock，lock 内没有外部调用；有 21d+1h 的 reconcile Timer，兜住"被 visit team 停掉、没有回报"的 visit；visit number 被 partner 占用时会改用下一个号码，不会停掉别人的 visit；controller 把已关闭的 Flow 映射为 `no_change`。
- rubric 没覆盖的风险：
  - `ReportVisitResult` 在 timeout handler 之后调用 RPC。遇到非 NotActive 的错误会按默认 retry 重试，visit 可能拖过 21 天才结束。
  - 子 Flow 的启动和停止依赖 `_ClientHolder` 晚绑定。做法和参考答案一样，可以接受。
  - 状态多了 `visit_unavailable`、`submitted`，不影响评分。
- 13/14
