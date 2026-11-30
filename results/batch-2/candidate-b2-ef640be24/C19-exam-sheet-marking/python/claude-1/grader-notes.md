# 768011ea (Python) 评分笔记

- 整体质量好：单个自循环 `ProcessSession` 调度，`for_range(1, free)` 限制 10 并发；顶层 `SheetGradingFlow` 通过 Client 用稳定 ID 启动，完成时回调 RPC 写入 `SHEET_RESULTS`，会话持久等待；收尾用 `force_complete_if_channels_empty`。
- 提交 RPC 锁 `ADMISSION`，并发提交串行化，满了返回 "send again later"，锁冲突也报成 send again later。
- 最严重问题：控制器不拒绝空首批（只检查 >2000），`OpenSession` 遇到空批次直接 `graceful_complete`，首个 Step 之前送到的答卷会丢失，正好是 rubric 第 2 条列出的失败情形。
- 小问题（不计分）：`SessionSummary` 输出时在已写入后的 `GRADED_COUNT.get` 上再加一次 graded，会重复计数。
- rubric 遗漏：没有覆盖首个 Step 写入首批时不受 2000 上限约束的窗口（参考答案同样如此）。
- 2: skill-gap — `dex-sdk/references/core/patterns.md:176-194` 短生命周期父 Flow 骨架没有“空首批”分支，也没有哪条 skill 说明 RPC 可能在首个 Step 运行前就发布消息；`core/channel.md:32` 只泛泛要求关闭前排空 Channel，没点出首个 Step 的这个竞态。
- 8/9
