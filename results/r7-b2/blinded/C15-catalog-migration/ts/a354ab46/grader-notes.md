# a354ab46 / C15-catalog-migration 评分说明

- 整体质量高：`StartMigration` 用 `goToMany` 同时启动 `ReadExportPage`（每次 Execute 读一页、cursor 放在 Step input、自环）和 `WriteExportPage`（`pages.forOne()` 单 writer、按页顺序逐条写入），Channel `exported-pages` 的 FIFO 保证导出顺序。compile 和 visualize 都 pass。
- 结束判定：最后一页消息带 `last=true`，由 reader 最后一次 Execute 发布后 `deadEnd`；writer 消费到这条消息才 `gracefulComplete({recordsRead, recordsWritten})`。属于 rubric 列出的「带 end 标志的 sentinel」可接受方案。
- 超时设置正确：每次导出调用 `AbortSignal.timeout(75s)`，`executeMethodTimeoutMs` 90s，`heartbeatTimeoutMs` 100s，都超过一分钟；writer 用 heartbeat checkpoint 记录页内进度，重试从 checkpoint 继续，重复写入靠 reference 去重。
- 最严重的 Dex 规则问题：无明显违规。小问题：写入 reference 用的是 `migration-<n>:<export ordinal>`，不是记录自身的编号（`record.id`）；只要导出顺序稳定就是稳定的去重键，所以判为 pass，但和题目说的 "record number" 字面意思稍有偏差。
- 小问题：`records-written` 每写完一页（500 条）才更新一次，进度粒度较粗；`recordsWritten` 由 `startOrdinal + length` 推算，没有真的计数，不过循环保证每条都写过。
- 小问题：`records-read`/`records-written` 在 `StartMigration` 里初始化为 0，发生在 fork 之前，不会和并行分支冲突，所以不影响第 7 项。
- rubric 没覆盖到的优点：读、写失败分别进入 `RecordReadFailure`/`RecordWriteFailure`，更新状态 Attribute 后 `forceFail`；writer 校验 pageIndex 和 written==read；controller 用 `requestId` + `IdReusePolicy.DISALLOW` + `ignoreAlreadyStarted` 处理重复启动。
- rubric 没覆盖到的风险（不计分）：整页 500 条放在一条 Channel 消息里，writer 慢时积压的页可能超过默认 `limits.maxFlowStateBytes`，rubric 已明确不按这一点评分。
- 技能指引：方案遵循了 core/step.md「Heartbeats and checkpoints」（heartbeat value 作为重试 checkpoint）和 WaitFor 不调用外部系统的规则，没有需要回溯的失败项。

rubric_passed/rubric_total: 9/9
