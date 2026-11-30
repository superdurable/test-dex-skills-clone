# a6829121 / C5-supplier-confirmation 评分备注

- 整体质量：高。单个 `AwaitSupplierAnswer` 用 `Wait.anyOf(confirm, decline, buyerCancel, Timer 48h)` 一次决策，Execute 先查 `hasTimerFired()`，confirm 先于 decline（定义 (b)）；RPC 只 publish；fulfilment 在 confirmed 分支的 Execute，以 PO number 为稳定键；结果写入 `po-status`/`po-note`，并作为 `gracefulComplete` 输出；controller 用 `client.getAttributes` 读状态，关闭后的 RPC 捕获 `FlowNotActiveOrNotFoundException`/`FlowClosingException`。compile 与 visualize 均通过（2 个 `start_input_unresolved` warning，因 start input 类型在别的文件中）。
- 最严重的 Dex 规则问题（rubric 未扣分）：`PurchaseOrderFlow.java:90` 在 `waitFor` 中 `status.set(context, "PENDING")`。dex-app-builder SKILL.md 的 "No mutation in WaitFor" 规定 WaitFor 除 Step execution local values 外不写 Dex state。这次写入幂等且无害，item 12 只看外部系统所以通过；应把初值放到 Attribute 默认值，或由读取方把 null 视作 PENDING（代码其实已经这样做了）。
- rubric 未覆盖：RPC 在 wait 已满足但 Execute 尚未提交的窗口内仍返回 `ACCEPTED`，消息随后被忽略，调用方会被误导（outcome 不变；controller 没把它当 outcome）。README 已说明 Timer 与 confirm 同时就绪时 Timer 胜出，符合「先到者决定」。
- 优点：start 用由请求内容派生的 `requestId` + `ignoreAlreadyStarted`，符合 skill 的 Start identity 规则。
- 能避免上述问题的 skill 指引：dex-app-builder SKILL.md "No mutation in WaitFor"；`references/go/primitives.md:174` 说 WaitFor 可以写 Attribute，与该规则冲突，建议 skills 统一措辞。

13/13
