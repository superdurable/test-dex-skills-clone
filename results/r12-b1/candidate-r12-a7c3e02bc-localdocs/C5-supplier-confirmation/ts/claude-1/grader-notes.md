# 062b7d45 / C5-supplier-confirmation 评分备注

- 总体质量较高：编译和 `dexcli visualize` 均通过；一个 `AwaitSupplierAnswer` 用 `Wait.anyOf(confirmations, declines, buyerCancels, Timer 48h)`，Execute 用 `hasTimerFired()` 判断 Timer，确认优先采用定义 (b)（声明顺序 + Execute 先查 confirmations），fulfilment 在确认分支 Step 中带稳定 key，有 `ExecuteFailure.proceedTo` 失败路由，结果同时写入完成输出和 `outcome` Attribute。
- 最严重的 Dex 规则问题（item 11 失败）：`cancelPurchaseOrder` 在 `outcomeAttr` 锁下写入 cancelled，但 confirm/decline RPC 不关闭这个"窗口"。当确认已提交并满足 AnyOf、而 Execute 尚未运行时（例如 Worker 宕机数小时），买方取消仍会写入 cancelled，Execute 第 92-95 行随即按 cancelled 完成，覆盖了先到的确认，违反"先到者决定"。
- 对应的 skill 规则："Close the window in the reply RPC and in the Execute on every branch"，以及 "A cancel that arrives after the last decision was consumed ... cannot change the outcome"（patterns.md 的 reply window / cancel 段落）。要么所有回复与取消 RPC 共用同一把锁并关闭窗口（定义 (a)），要么取消 RPC 只发布 Channel、由 Execute 决定。
- rubric 未覆盖的次要问题：持锁的 `AwaitSupplierAnswer.execute` 未设置短重试预算（skill 要求 locked Execute 给出 explicit short retry budget）；confirm/decline 在 Timer 已触发后仍可能返回 "recorded"（README 已说明 "recorded" 仅表示已排队）；`lateSafe` 把从未启动的采购单也报告为 "already-decided"。
- decline 分支是 else 兜底（`declined?.note ?? ""`），在当前设计下可达性正确（取消 RPC 总是先写 outcome），但较脆弱。
- 好的方面：用 `skipTimer` 测试截止分支而非缩短业务时长；`IdReusePolicy.DISALLOW` + `requestId` 保证启动幂等；无时钟计算。
- rubric_passed/rubric_total: 12/13
