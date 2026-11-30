# a4e82cb6 / C5-supplier-confirmation 评分笔记

- 整体质量：结构紧凑，能编译，`dexcli visualize` 无 error。采用定义 (a)（server commit order）：三个 RPC 和 `AwaitSupplierAnswer` 的 Execute 共用 `po-outcome` 锁，首个提交的回复胜出，晚到的回复不改结果；fulfilment 放在独立的无锁 Step `HandOffToFulfilment`，用稳定的 `poId`；controller 的 start/RPC/读 Attribute 和关闭后 409 处理都正确。
- 最严重的 Dex 规则问题：RPC 直接写最终结果。`decide()`（`PurchaseOrderFlow.java:103-111`）在 RPC 里把 `po-outcome` 设为 CONFIRMED/DECLINED/CANCELLED，`po-outcome` 同时充当窗口和最终结果，Execute 只是照着走。skills（`dex-app-builder/SKILL.md` "Ranked events keep their business priority rule"）要求回复 RPC 只发布回复、只改窗口标志，由等待 Step 的 Execute 决定并记录结果。这导致第 1、11 项不通过。
- 第二个问题：Execute 没有调用 `HasTimerFired`，也不检查哪个 Condition 有结果，而是用"结果还是 AWAITING"推断超时（第 69 行注释）。这违反"never infer 'deadline passed' from 'no Channel result'"（`SKILL.md:270`、`references/core/step.md:74`），导致第 2 项不通过。在这个设计里逻辑上等价（RPC 写 Attribute 和发布在同一次提交），但它依赖了 RPC 写结果这个反模式。
- rubric 没覆盖的地方（好）：controller 对 `RpcLockConflictException` 有限次退避重试；start 用 requestId 加 `ignoreAlreadyStarted`，详情不同返回 409；区分 SUPPLIER_TIMEOUT 和 BUYER_CANCELLED。
- rubric 没覆盖的地方（坏）：`po-outcome` 在 fulfilment 完成前就显示 CONFIRMED，GET 看到 CONFIRMED 时 `fulfilmentRef` 可能为空；README 第 22-24 行说"confirmation-wins-tie 无法单独编码"，措辞偏向放弃优先级，但代码确实实现了定义 (a)，所以第 4 项仍通过。
- visualize 警告 `locked_method_external_call`（`current.isFinal`）是误报，`isFinal` 是纯 record 方法；`start_input_unresolved` 只影响 Dex Web 表单，不影响行为。
- 如果遵循 `references/core/patterns.md` 的 "Close a reply window with an Attribute lock"（RPC 只关窗口加发布 Channel，Execute 先检查 `HasTimerFired` 再读 Channel 结果并写结果 Attribute），第 1、2、11 项都能通过。

rubric_passed/rubric_total: 10/13
