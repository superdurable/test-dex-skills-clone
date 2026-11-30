# 49f3eecd 评分笔记（Go）

- 总体质量高：调度用 GoToMany 防漂移，reference 稳定，失败记录带原因，人工决策按导出编号 key 并在 StateRevision 锁下检查+认领，完成依赖 GracefulComplete 等待未决的人工分支。
- 最严重问题：runExport 的 RetryPolicy 没有设置 TotalDuration（flow.go:374-378）。默认 4 小时，每次尝试最长约 2h05，第二次失败后超出预算，第三次尝试不会被调度，与"3 次尝试"要求不符。
- 次要：scheduleExport 在 Timer 已触发时忽略同时被消费的 Channel 消息且不清 PendingRequest（flow.go:304-318），若 AnyOf 同时消费了请求消息，CanRequestExport 可能永久为 false；rubric 未覆盖此边界。
- 加分但 rubric 未覆盖：每个导出的完整记录（ExportRecords）、Dex Web Action 与权限、超时时把方法超时写入原因。
- 失败项原因分类：
  - #6 `skill-gap`：dex-sdk/references/core/step.md:154 写"Always set the retry total duration explicitly for a long-running Step, because its default is long"，理由有误导（默认 4 小时对 3×2h 尝试反而太短），也没有说明预算必须覆盖 最大尝试数×方法超时+退避。
- 若遵循 core/step.md 时间界限表并把 TotalDuration 设为约 8 小时，可避免 #6 失败。

rubric_passed/rubric_total = 11/12
