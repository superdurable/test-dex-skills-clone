# 6e5a1b9c 评分说明（Java）

- 整体质量好：StartMigration 用 goToMany 同时启动 reader 和单一 writer，Channel 每条消息一页，writer 用 forOne 按顺序逐条写，用 heartbeat 检查点在页内续写；最后一页带 last 标记作为结束标记，writer 写完它才 gracefulComplete，reader deadEnd。
- 最严重的 Dex 规则问题：ReadExportPage 的 StepOptions 只设了 executeMethodTimeout 3 分钟，没有 heartbeatTimeout，导出调用一次最长静默一分钟，默认一分钟的 heartbeat timeout 会让正常的 attempt 失败。
- rubric 没覆盖的：读写计数都由 record number 推算（firstRecordNumber-1+size），依赖导出编号从 1 连续，换成真实导出会算错；报告里的 read 直接等于 written，不是独立计数。容量（Channel 积压）不评分。
- 第 9 项的“type names”按 Flow 和 Step type 判定。
- 失败原因分类：
  - 第 2 项 `agent-slip`：`dex-sdk/references/core/step.md:165` 明确写“非 streaming 的 provider 调用整段静默，heartbeat timeout 至少要等于一次静默调用的 method timeout”；agent 没有照做。另注：core 只说默认值 “short”，Java `java/primitives.md:157` 的 StepOptions 段没有重复这条规则。
- 按 step.md 的 Heartbeats and checkpoints 一节设置 heartbeatTimeout(2 分钟) 即可避免失败。

8/9
