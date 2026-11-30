# C18-translation-accounts / 869b0229 评分笔记

- 总体质量高：结构几乎逐条对应 skill 的 Long-lived parent + Partitioning + Back pressure，并把翻译做成 top-level child Flow（`translation-<submission>`，Disallow reuse，report ChannelMap + 15 分钟 reconcile Timer），编译和 `dexcli visualize` 都通过。
- 关闭流程正确：close RPC、AdmitDocument、slot 的 take 共用 `account-state` 锁；关闭后 slot 取到的文档经 `RecordHandoff(Returned)` 交回 submission 重新提交；空闲 slot 走 graceful completion Condition 以 DeadEnd 结束（Channel 优先于该 Condition，所以排队文档不会丢）。
- 重开：submission 遇到 not-found/inactive 就用 `AllowIfNotRunning` 启动账号 Flow，并在同一次 attempt 内重试 RPC；start input 不带文档，但文档一直由 submission Flow 持有，等价且不丢。
- 没有明显违反 Dex 规则的地方。最值得注意的偏差：被拒后的重提交是固定 30 s 的 Timer 循环，没有退避；skill 的 Back pressure 写的是返回 error、由 Step retry policy 做持久退避。500 满载时会产生大量锁冲突和 submission history。
- 小问题：`ReportTranslationOutcome` 和 `RecordHandoff` 调用没有带稳定的 Request ID（skill 要求 `report:<child Flow ID>`）。重试可能重复 publish，残留的 `Returned` handoff 可能让 submission 多做一次重提交（翻译本身靠 Flow ID 去重，不会重复调 vendor）。reconcile 之后到达的 report 会留在 ChannelMap 里（README 自己承认了）。
- 额外设计：启动 2000 个翻译后自动轮换 run，控制 history 增长，合理。controller 不提供按编号 retry（不计分）。
- rubric 漏掉的点：没有检查 report RPC 的 Request ID 和幂等性；没有检查重复 offer 对 slot 计数的影响（重复副本会短暂多占一个 slot，计数也会偏大）。
- 按 skill 的 Back pressure（"submit Step returns an error so its retry policy backs off durably"）和 flow.md 里 report Request ID 的规则去做，就能避免上面两处偏差。

rubric_passed/rubric_total: 9/9
