# 6584f54e (Java) grader notes

- 整体正确但代码压缩、可读性差（每个 `getStepOptions` 一行写完），Step explanation 很泛（"Apply the dispatch-note operation."）。
- 设计与 rubric 一致：四个阶段各自一个 Step，1 小时重试后进入从失败阶段开始的逆序 Undo 链，每个 Undo 1 天重试，`MarkFailed` 设 FAILED 并 `forceFail`。
- 引用 `<flowId>/<stage>` 与 `<flowId>/undo/<stage>` 稳定、互不相同。
- 注意：Undo Step 声明 `Step<TransferRequest>` 并把 `r` 传给 `warehouse.undo`。Java SDK 1.45.2 javadoc 说失败路由的恢复 Step 收到 null 输入，所以真实适配器拿到的 `r` 可能是 null；此处 stub 不用它，按引用撤销仍正确。skills `java/error-handling.md` "runs a registered recovery Step with the same input" 与该 javadoc 矛盾，示例直接用 `order.orderId()`，值得核实（不影响本 run 评分）。
- Undo 用尽 1 天后会继续走下一个 Undo，最终仍标 FAILED，没有"补偿未完成"的单独状态；prompt 未要求，未扣分。
- 没有发现 Dex 规则违规。无失败项，无需归因。

14/14
