# b204c136 / C7-adoption-withdrawal 评分笔记

- 总体：质量高。`HomeVisitFlow` 是独立 Flow，采用 rubric 认可的替代设计：Client `startFlow`（稳定 Flow ID、`requestId`、21 天 `timeoutMs` 和 HANDLER 策略），结果经 `recordVisitResult` RPC 发回 `visit-reports` Channel。撤回走 Channel，每个等待都把它放在第一位；做决定的 Execute 持有 `closed` 锁，并且先检查是否有排队的撤回；`StopFlow` 在不持锁的 `WithdrawApplication` Execute 里；客户端通过 Flow 构造函数拿到延迟绑定的 `ClientHolder`。compile 和 visualize 都通过（只有 2 个 `start_input_unresolved` warning）。
- 最严重的 Dex 规则问题：没有违反 rubric 的硬性问题。下面这条最值得注意：`recordVisitResult` 用 `visitRunId` 过滤，而 `visitRunId` 要等 `StartHomeVisit` 的 Execute 提交后才写入（application-flow.ts:98,285）。visit 如果很快结束（例如固定返回 pass 的服务），结果报告可能在提交之前到达而被 "ignored"，只能靠每天一次的 `ReconcileVisit` 补回。结果不会丢，但最多会晚 24 小时。
- 每日 reconcile Timer 在 canonical order 中排在撤回 Channel 前面，但 Execute 通过 `executeLoadChannels` 检查待处理的撤回，所以撤回仍然获胜。这符合 skills patterns.md 中 "Make the Timer branch handle a cancel that may still be queued" 的要求。
- rubric 没覆盖的优点：用 `requestId` 加 `ignoreAlreadyStarted` 让启动可以安全重试；处理了 visit 号码被别人占用的冲突（RejectVisitStart）；visit 服务故障时用 `ExecuteFailure.proceedTo` 继续轮询；锁住的 Step 不调用外部系统（符合 attribute.md:48）；controller 对 `RpcLockConflictError` 做有界重试。
- rubric 没覆盖的缺点：设计偏复杂（runId 认领加 reconcile 循环），比 SubFlow 方案多了上面那个竞态窗口；只有真正停掉 visit 时才写 `stopped-visit-number`，visit 已经结束时只写 `visit-stop-result=already-ended`。初始状态 "starting-home-visit" 不是写入的值，而是 controller 在没有值时给的默认值。
- 如果遵循 skills：patterns.md cancel-case 推荐 SubFlow Condition 加 `subFlowID()`，用它就不需要 runId 过滤和 reconcile，也就没有这个延迟窗口。
- 得分：14/14
