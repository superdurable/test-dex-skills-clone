# C7-adoption-withdrawal / 98d5af74 评分笔记

- 总体：质量高。visit 用独立的顶层 `HomeVisitFlow`（Client 启动、稳定 ID `adoption-visit-<n>`，结果通过 `notify_visit_changed` RPC 发 Channel 回传，加 reconciliation Timer 兜底），属于 rubric 认可的替代设计；21 天 Flow timeout 同时覆盖 partner 直接启动。compile 与 visualize 均通过。
- 竞态处理扎实：`withdraw`/`decide` RPC 与各决策 Step 的 Execute 共享 `APPLICATION` lock，RPC 在同一次 commit 写 status 并 publish，Execute 一律先查 WITHDRAWN，撤回赢所有平局。
- 停止 visit 没有用 `StopFlow`，而是调用 visit 自己的 `stop_visit` RPC（取消 `CheckHomeVisit` 并 `force_complete`），closing/not-found 视为已停止；效果等价，按评分规则 2 判通过。
- 最严重的 Dex 规则问题（轻微）：`decide` 返回 `True`（已接受）后、`AwaitCounselor` Execute 提交前，`withdraw` 仍会清空 `counselor_decision` 并赢（`adoption_application.py:285-290`，其 races.py 也刻意测了这一点）。参考答案在 decision 未被消费前也有同类窗口，但本方案窗口延伸到 Execute 提交，且已告知顾问"已接受"，与"顾问决定后撤回不改变任何事"存在语义张力。
- 其他小问题：`home-visit` Attribute 触发 visualize 警告 `lock_requirement_not_declared`（实际所有写都持 lock，属未声明 `writes_require_lock`）；application 每 1 分钟 Timer 轮询长达 21 天，visit 每 15 分钟轮询，事件数偏多。
- rubric 遗漏：未考察 decision RPC 已返回成功后能否被撤回覆盖；未考察轮询唤醒成本；item 2 要求读 Flow output，本方案读 Attribute（同样持久），rubric 对此未明确。
- 若遵循 skills `core/patterns.md` cancel-with-child-flows（`StopFlow` 子 Flow ID）与 lock 声明指引（`writes_require_lock`），可避免上述偏差和警告；若在 README 中按定义 (a) 明确"首个提交的请求被接受、后到的拒绝"，可消除决定后被覆盖的问题。

14/14
