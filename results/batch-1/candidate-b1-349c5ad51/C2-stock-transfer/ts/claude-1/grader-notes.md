# ef57d26f (ts) grader notes

- 整体：质量高，visualize 通过且无诊断。BeginReversal 根据 completed-stages 算出失败的 stage，标为 uncertain。ReverseStages 每次执行撤销一个 stage 并 goTo 自身：对不确定的 stage 先用 forward reference 重放，返回 applied 才撤销，被拒绝就跳过。这避免了“为撤销而先应用”的永久拒绝卡死问题。
- Dex 规则：未发现违规。reference 只由 Flow ID 和 stage 组成；GetDexDisplay RPC 只读 Attribute。
- 设计点：ReverseStages 每次执行都有独立的 1 天重试预算，四个 stage 全撤销时最长可达约 4 天。按 rubric 的“逐个 undo 链”替代方案可接受，但严格说超出“撤销最多重试 1 天”的字面意思。
- 撤销中被拒绝（如库存不足）会抛错重试，而不是静默跳过，符合“不吞错误”的规则。
- rubric 漏掉：Dex Web 的 indexed-attribute 和 dex:field 注解是额外加分项，不计分。

14/14
