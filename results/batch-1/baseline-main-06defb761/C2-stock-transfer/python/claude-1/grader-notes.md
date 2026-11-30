# d4b4322a (python) grader notes

- 整体：业务设计最细致的一份。STAGES_DONE Attribute 记录进度。RollBackTransfer 读 `recovery_error.attempt_progress`，非 NOT_STARTED 时把失败的 stage 也算进去，再用原 reference 调 `reverse_operation`（契约是未应用则 no-op 且以后不再应用）。这样处理不确定的 stage 不需要重放前向操作，和 reference 方案一致。
- 最严重问题（不属 rubric）：`dexcli visualize` 失败。所有 Step 继承 `_WarehouseStep`，analyzer 只读直接继承 `Step` 的类（step_inheritance_unsupported ×6）。运行时没问题，但 FDG 和 Dex Web 看不到图。
- 已核对 SDK：`Attribute.get` 在未设置时返回类型默认值（int 0、str ""），不会抛 KeyError，所以 `done < len(STAGES)` 安全。
- 额外行为：warehouse 明确拒绝（`applied=False`）时直接走撤销，不再重试，合理。
- 可避免的指引：dex-sdk Python 参考里“Step 类直接继承 `Step`”的 analyzer 约束，可避免 visualize 失败。
- rubric 漏掉：可视化/FDG 结构不计分。

14/14
