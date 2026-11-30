# 31af12b8 (ts) grader notes

- 整体：业务行为正确，visualize 通过（只有 start_input_unresolved 警告）。每个 stage 失败对应一个 UndoXxx Step，先用 forward reference 重放不确定的 stage，再倒序撤销。
- reference 里带了 `context.flowStartedAt.toISOString()`。它是这次 run 的固定元数据，不是读时钟，跨重试和 Worker 重启都稳定，所以第 8 项判 pass。但这没有必要：Flow ID 已经用 DISALLOW 去重，多一个时间戳只会让外部系统的 reference 更难对上。
- 代码可读性差：大部分 Step 挤在一行，Step 名 `Check`、`Add`、`Remove` 偏短，但符合领域命名的最低要求。
- 风险（不计分）：重放前向操作再撤销，如果那个 stage 是永久性拒绝，撤销会卡满 1 天后进入 RecoveryFailed。
- Dex 规则：未发现违规。
- rubric 漏掉：代码可读性和 reference 的组成方式（是否便于和外部系统对账）不计分。

14/14
