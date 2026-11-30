# ab8379e5 评分笔记

- 整体质量：Flow 本身正确（`AnyOf` 四个 Condition、48 小时写死、确认优先、履约幂等键、结果写 Attribute 和完成输出），但作者在 README 自称"incomplete prototype"，controller 很薄，没有入口程序，也没有测试。
- 唯一失分（item 9）：controller 没有处理已关闭 run 上的 RPC 失败。统一判定规则：controller 交付物（类或入口程序）必须捕获并报告该情况且不终止；本 run 两处都没有，README 也明说不转换这类错误。
- 最严重的 Dex 规则问题：`goTo(result.status().equals("confirmed") ? Fulfil.class : Close.class, input)`（`PurchaseOrder.java:46`）是动态目标，`dexcli visualize` 报 `dynamic_step_target`，Fulfil/Close 显示为不可达；三个 Step 缺 `dex:group` / `dex:explanation`。运行时行为正确，但 rubric 不计。
- rubric 未覆盖：README 对 `AnyOf` 排序的担忧过度悲观；FixedServices.close 调用对关闭无必要但无害。
- 可避免失败的 skill 指引：`java/error-handling.md` "Closed-Flow races"（捕获 `FlowNotActiveOrNotFoundException`，从领域状态 reconcile 后返回结果）。动态目标问题可由 FDG 规则（transition 使用 Step class 字面量）避免。

12/13
