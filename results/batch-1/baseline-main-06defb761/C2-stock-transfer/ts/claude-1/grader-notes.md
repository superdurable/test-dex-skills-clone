# cef4123b (ts) grader notes

- 整体：结构清楚，撤销拆成逐个 Step 的链（UndoArrivalNote -> UndoRemoveFromSource -> UndoDispatchNote -> MarkFailed），这是被接受的替代方案。但 objective 编译失败（job.json 没有给原因；package.json 用 `@types/node ^26.0.0` 和 `@superdurable/dex ^1.45.16` 范围版本，没有锁定版本），visualize 被跳过。
- 最严重问题（第 5 项）：代码注释明说“失败的 stage 不撤销，因为它从没报告成功”（transfer-flow.ts:140-141）。题目明确写了系统可能在已应用后超时；如果最后一次应用后系统一直不可用，那个 stage 已生效却不会被撤销，库存和账本回不到原状。其他 7 份都处理了这种不确定的 stage。
- 判分说明：rubric 第 5 项的“跟踪已完成 stage”选项字面上能套用，但它的 Required 是“恢复原状”。我按业务行为和 skill 规则判 fail。如果协调者认为只按字面选项判，这一项可改为 pass（13 -> 14）。
- 可避免的指引：dex-sdk 的 `recovery_error.attempt_progress` / StepAttemptProgress 说明（只有 NOT_STARTED 能保证没执行）和 patterns.md 的 Execute failure recovery。
- rubric 漏掉：编译失败本身不影响任何 rubric 项；“不确定 stage”在 rubric 里没有单列，建议补一句。

13/14
