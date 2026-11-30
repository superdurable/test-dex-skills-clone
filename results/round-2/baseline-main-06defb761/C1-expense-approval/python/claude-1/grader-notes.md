# 79712341 评分笔记

- 整体：设计清晰正确。RPC 和升级 Step 共用 CLAIM 锁，决定先在 RPC 中原子记录再唤醒 Step；付款引用稳定，重试 14 天。
- 唯一扣分：3 天截止时间做成 `ExpenseClaimFlow(manager_deadline=...)` 参数，演示 controller.py:137 把它缩短到 3 秒，按 owner 规则 item 2 不通过。
- 最严重的 Dex 规则问题：没有 rubric 内的规则违反。visualize 失败，原因是缺少 `dex:group` / `dex:explanation`，以及 `_route_after_decision` 把 Execute 的决定藏在 helper 里 (hidden_dex_decision)。
- rubric 未覆盖：FDG 指令缺失导致 Dex Web 图无法生成；只有一个 Channel 作为唤醒信号，决定内容放在 Attribute，属于合理设计。
- 可避免失败的 skill 指引：Deferred choice 的 "Test the deadline branch by skipping the Timer with the Client, not by shortening the business deadline"；dex-app-builder 的 fdg-authoring（每个 Step 一个 dex:group 和 dex:explanation，Execute 直接返回决定）。

rubric: 15/16
