# 6ed7deb5 / C7-adoption-withdrawal 评分笔记

- 总体质量高：`HomeVisitFlow` 是独立 Flow，用 Client 以 `visit-<n>` 启动，结果经 `reportVisitResult` RPC 回到 Channel（rubric 认可的替代设计）；withdraw RPC 在 status 锁下写 `WITHDRAWN` 并 publish，决策 Step 在同一把锁下复查，平局时 withdrawal 都赢；21 天 Flow timeout 加 `handleTimeout`，所有启动入口都经过 `startHomeVisit`。
- 最严重的 Dex 规则问题（导致第 4 项失败）：`CloseWithdrawn` 只捕获 `FlowNotActiveOrNotFoundError`，没有把 `FlowClosingError` 当作已停止（`adoption-application-flow.ts:185`）。skill 的 TS/Go primitives 写明 StopFlow 在 Flow 关闭中时返回 closing 错误，两种都要当作已停止。该 Step 只有 `executeRetry`（5 次/5 分钟）没有 `executeFailure`（行 173-175），重试耗尽时申请以失败结束，而不是 withdrawn。
- 依赖注入：Client 通过构造函数传入的可变 `VisitWiring` holder，在 Client 创建后才赋值（`app.ts:19-37`）。这等价于 skill 推荐的 late-bound provider，不是全局变量，这部分不扣分；但带可变可选字段的 holder 不如 `() => Client` provider 干净，`!` 非空断言也掩盖了未初始化风险。
- AwaitVisit 的 6 小时 reconcile Timer 按 canonical 顺序会在平局时先于 withdrawal 胜出，正确性靠 `ApplyVisitOutcome` 加锁复查 status 保证。rubric 没有覆盖这种“Timer + 锁内复查”的组合，此处判通过。
- rubric 没覆盖的优点：防丢报告的 reconcile、withdrawal 早于启动时不再启动 visit、记录 `visit-stop-result`、真实 Dex Server 集成测试（7 个场景）。
- rubric 没覆盖的小问题：`CloseWithdrawn` 在 visit 已 `terminated` 时一律记为本次 stopped，visit 团队先前手动停止的情况会被误记；visit 被手动停止后要等 6 小时 reconcile 才会 decline；`application-details` 只在 start 时写入（visualize 有一条 warning）。
- 如果遵循 `dex-app-builder/references/typescript/primitives.md` 的 Client 示例和 Go primitives 的 StopFlow 说明（not active / closing 都当作已停止），就能避免上面的 `FlowClosingError` 缺口。

rubric_passed/rubric_total: 13/14
