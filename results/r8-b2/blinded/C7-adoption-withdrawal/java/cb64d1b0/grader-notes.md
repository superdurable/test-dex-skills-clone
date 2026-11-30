# C7 cb64d1b0 评分笔记

- 整体质量：设计较完整。HomeVisitFlow 是独立 Flow，由 Client 以稳定 ID 启动，结果通过 RPC 写回 Channel；有 21 天 Flow timeout，withdraw/decide 都走 RPC + Channel，Controller 覆盖启动、两个动作和状态读取。但用 status Attribute 而不是"哪个 Condition 被消费"来裁决优先级，引入了两个竞态缺口。
- 最严重的 Dex 规则问题（item 4）：`StartHomeVisit.execute` 是 at-least-once 且没有幂等处理。第一次尝试已启动 visit 但结果未提交，此时 withdraw 到达；重试读到 WITHDRAWING，走 `WithdrawApplication(null)`，跳过 `stopVisit`，申请以 withdrawn 关闭而 visit 继续运行，访视员仍会被派出。visitNumber 是确定性的，本可直接传入。
- item 6：`withdraw` RPC 只看 status，不看 `candidate`。lock 不覆盖 WaitFor，所以 `AwaitCounselor` 的 WaitFor 已消费 decision、Execute 还没拿锁时，withdraw 仍能把结果改成 withdrawn，违反"决定之后撤回不改变任何事"。
- item 5 通过：5 分钟 reconcile Timer 按 canonical order 先于 withdrawals，但 Execute 都会先检查 WITHDRAWING（`DecideVisitOutcome` 在 execute lock 下检查），所以平局时 withdrawal 仍然胜出。
- objective：visualize 记为 fail，但失败只来自草稿文件 `.local/RaceProbe.java`（缺 dex:group/dex:explanation）；两个交付的 Flow 文件 visualize 都通过。
- rubric 未覆盖：额外的 5 分钟轮询 reconcile（describeFlow/getAttributes）和 retryVisit RPC 属于过度设计；`.local/` 留下了 dex-sources.jar、多份 dev server 数据目录和 RaceProbe 草稿，工作区不干净。好的方面：stopFlow 对 not found/closing 的处理正确，且只在确认 TERMINATED 后才记录 stoppedVisitNumber。
- 可避免失败的 skill 指引：`core/step.md` 的 Durability/Attempts（Execute 可能重跑，副作用要按稳定 ID 幂等重做）可避免 item 4；`core/patterns.md` 的 "A lock covers one Step method. It never covers a WaitFor"，以及 cancel-with-child-flows 模式（按被消费的 Condition 分支，而不是读可变 Attribute）可避免 item 6。

12/14
