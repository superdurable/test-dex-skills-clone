# 9e18a9f4 (python) grader notes

- 整体：质量高。visualize 通过，Step 都有 `dex:group` / `dex:explanation`。last-completed-stage Attribute 记录进度，撤销时先用同一 reference 重放失败的 stage，再从新到旧撤销，覆盖了“超时后其实已应用”的情况。
- Dex 规则：未发现违规。外部调用都在 Execute 中，reference 由 transfer ID 加 stage 组成，跨重试和 Worker 重启都稳定。
- 撤销耗尽 1 天后进入 MarkReversalIncomplete 并 force_fail，同时 REVERSAL Attribute 给出可读原因，比题目要求更完整。
- 风险（不计分）：撤销会先重放失败的前向操作。若该 stage 是永久性拒绝，撤销会卡满 1 天。题目只描述“不可用”，所以可以接受。
- rubric 漏掉：Attribute 存了整个 Transfer 输入和撤销进度，对运维有帮助，但不计分。

14/14
