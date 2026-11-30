# 1396d5b7 (Java) grader notes

- 整体质量高：五个前向 Step 各自独立、1 小时 `totalDuration`、`onExecuteFailureProceedTo` 进入从失败阶段开始的逆序补偿链，补偿 1 天重试，最后 `forceFail`。
- 补偿 Step 用 `Step<Void>` 并把请求存进 `transfer-request` Attribute，与 Java SDK 1.45.2 `StepOptions.onExecuteFailureProceedTo` 的 javadoc（恢复 Step 收到 null 输入）一致，比 skills 的 Java 示例更稳。
- 引用 `<transferId>-<op>` 与 `undo-<ref>` 稳定且每个操作不同；补偿按原引用撤销、未执行时为 no-op，覆盖了"超时但已生效"的阶段。
- `RemoveSourceUnits` 捕获 `InsufficientStockException` 后 `goTo(ReverseRemoval)` 而不是在 Execute 内补偿，符合规则。
- 加了 `MarkReversalIncomplete` 处理补偿 1 天仍失败的情况，状态可读（`reversal-incomplete`）。
- 没有发现 Dex 规则违规。rubric 未覆盖：补偿链拆成 4 个 Step 时总时长可达 4 天（rubric 已接受拆分）。
- 无失败项，无需归因。

14/14
