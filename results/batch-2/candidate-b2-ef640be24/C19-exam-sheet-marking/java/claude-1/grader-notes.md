# 7f491903 (Java) 评分笔记

- 整体质量高：会话 Flow 用单个自循环的 `DispatchSheets` 做调度器，`sheets.range(1, free)` 保证并发不超过 10 并填满空位；收尾用 `forceCompleteIfChannelsEmpty(sheets, finished)`，fallback 回到自身。
- 阅卷任务是顶层 `SheetGradingFlow`（Flow ID = 阅卷号），由会话通过 Client 用稳定 ID 启动，阅卷 Flow 结束时通过 RPC 把结果发到 `sheets-finished` Channel，会话持久等待。这是 rubric 允许的设计。
- 提交 RPC 和 `DispatchSheets` 声明同一组 Attribute 锁（`waiting-count`、`next-sequence`），所以容量检查不会被并发提交超额。控制器在启动前拒绝空批次和超过 2000 张的批次。
- 没有违反 Dex 规则的地方。小风险：如果 `ReportSheetFinished` 的重试用尽（24h），对应的槽位会一直占着，会话无法结束（rubric 没覆盖）。
- rubric 遗漏：没有覆盖阅卷失败计数（本解有 `failed-count`，算加分项）。
- 9/9
