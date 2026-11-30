# b8901790 C7-adoption-withdrawal 评分说明

- 整体质量高：采用 rubric 认可的替代设计，`HomeVisitFlow` 为独立顶层 Flow，由 `StartHomeVisit` 的 Execute 用稳定 ID `adoption-visit-<n>` 和 request ID 通过 Client 启动，结果经 `recordVisitOutcome` RPC 回写 Channel，持久且不丢不重。编译和 `dexcli visualize` 均通过。
- 撤回优先级用"共享 `applicationState` 锁 + `withdrawing` 状态"实现：RPC 与决策 Step 的 Execute 同锁，Execute 先查 `withdrawing`，README 写明了"同一时刻"的定义，满足 (b) 的保证且更强。
- 停止 visit 没有用 Client `StopFlow`，而是调用 visit 自己的 `stopVisit` RPC（固定 runId，取消检查 Step 后正常完成）；保证等价，已关闭错误按已停止处理，判通过。
- 最主要的 Dex 问题（不扣分）：`AwaitHomeVisit` 每 60 秒用 Timer 唤醒一次去 `describeFlow` + `getAttributes` 对账，visit 最长 21 天，单个申请约 3 万次 Step 执行和 6 万次跨 Flow Client 调用，history 和成本膨胀。skills 的 Flow 边界规则提醒跨 Flow 的频繁交互应避免；对账间隔应放宽到小时级，或只在 visit 超时点之后对账一次。
- 撤回窗口延伸到决策 Step 拿到锁之前：顾问 RPC 已返回 accepted:true 后仍可能被撤回覆盖，README 说明了 accepted 只表示已接收，可接受但对调用方略反直觉。
- rubric 未覆盖的优点：partner 直接启动、重开 visit 均套用 21 天上限；visit 被员工停止或超时会让申请以 `visit_unavailable` 拒绝；FinalizeWithdrawal 只在真正停掉时记录 `stoppedVisitNumber`。
- rubric 未覆盖的不足：设计比参考答案复杂很多（5 个 Step、额外的对账循环和请求去重），可维护性一般；单个状态 JSON Attribute 合并了 status 与 stopped visit 编号，可读但粒度较粗。
- 若遵循 skills `patterns.md#cancel-with-child-flows` 的 SubFlow 写法（`AnyOf(cancel, SubFlow)` + `stopFlow(subFlowID)`），可省去对账 Timer 和回报 RPC；本题 prompt 允许独立 Flow，故不扣分。

rubric_passed/rubric_total: 14/14
