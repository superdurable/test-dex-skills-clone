# 2a1d1277 评分笔记（TypeScript）

- 总体质量很好：调度、重试预算（3 次 / 8 小时 / 2 小时心跳）、稳定 reference、按 编号-轮次 key 的决策 ChannelMap、controller 调用时带 failedExports 实例锁和加载，与 reference 的设计一致或更严。
- 没有发现违反 Dex 规则的问题。
- 次要：CollectTakings 在整个方法调用（含重试与退避）期间持有 meterCursor 锁，会串行化并发导出的汇总，但不影响导出节奏；publishOperatorRequest 读 Channel size 时没有显式加载 singleton Channel，也没有加锁，只影响"已有待处理请求"的提示准确性；Flow/Step 都写了 getStepType 覆盖。
- rubric 未覆盖的优点：金额在 CollectTakings 中计算一次并随输入携带，人工重试时 reference 和金额都不变；demo 用 skipTimer 跑通了失败、逐个决策、重复决策被拒和完成的场景。
- 无失败项。

rubric_passed/rubric_total = 12/12
