# 8b489611 / C7-adoption-withdrawal 评分笔记

- 整体质量高：两个顶层 Flow（`ApplicationFlow`、`HomeVisitFlow`）在同一 Registry；visit 用 Client 以稳定 ID `visit-<n>` 启动，再用 Timer 轮询 `describeFlow` 等结果；真实调用提供的 visit service，booking reference 为 `flowId:runId`；`stage` lock 让 withdraw/decide/DecideAfterVisit 按提交顺序裁决，README 写明“same moment = commit order”。
- 最严重的 Dex 规则问题（item 4 失败）：`StartVisit.execute` 先读 `stage`（`application-flow.ts:107-108`），Execute 重试前若已有一次尝试启动了 visit Flow（响应丢失或 Worker 在提交前崩溃）且 withdraw 已提交，重试直接跳到 `HandleWithdrawal`，`visitNumberAttr` 未设，`:256` 跳过停止，visit 仍在 service 上排期，visitor 照样上门。visit number 是确定的（`visitNumberFor`），本可无条件停止。
- 停止机制没用 Client `StopFlow`，而是 visit Flow 的 `stopVisit` RPC（cancelingSteps + `CancelVisit` 调 `/cancellation`），主路径与 StopFlow+cancel 等价且更完整，按等价设计接受。
- 客观检查：compile pass；job.json 里 visualize 为 `error`（工作区无 node_modules）。我在 /tmp 用 typescript 5.9.3 重跑：`home-visit-flow.ts` valid，`application-flow.ts` 报 `dynamic_class` 阻断诊断（`StartVisit`、`AwaitVisit`、`HandleWithdrawal` 构造器注入 clientProvider 的类），记为 fail。
- rubric 漏掉的问题：轮询上限 30s/60s，21 天内约 6 万 + 3 万次自 `goTo` Step 执行，history 膨胀（参考答案每 6 小时查一次）。
- rubric 漏掉的问题：`HandleWithdrawal` 固定旧 `runId` 调 `stopVisit`；visit team 在 `AwaitVisit` 期间重试 visit（新 run）时，withdrawal 得到 not found 而放过新 run 的 booking；`AwaitVisit` 见到新 run 会判 `error` 并 decline 申请。
- rubric 漏掉的问题：`HandleWithdrawal` 只捕获 `FlowNotActiveOrNotFoundError`，`FlowClosingError` 靠 Execute 重试消化，可接受但不精确。
- 好的地方：partner 直接启动复用同一 `visitStartOptions`（21 天 + `handleTimeout` 兜底取消）；visit 到期时也在 service 上取消，超出 rubric 要求。
- 若遵循 skill 的 Execute 重试安全规则（Execute 可能在副作用生效后重试，分支判断不能让已发生的副作用失去补偿），并按 cancel-with-child-flows 模式无条件按已知 visit ID 停止并取消，就能避免 item 4 的失败。
- 若遵循 skill 的 visualize/FDG 规则（Step 类保持静态可分析、避免被判为 dynamic class 的写法）并在交付前跑 `dexcli visualize`，可避免客观检查失败。

13/14
