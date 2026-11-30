# C15 abd9b10e 评分笔记

- 总体质量高：GoToMany 同时启动 reader 和 writer；reader 每次 Execute 读一页，把页面存进 SQLite spool（`PageSpool`，外部存储替身，边界清晰），只往 `page-ready` ChannelMap 发页号；writer 单链 `AwaitExportPage` -> `WriteCatalogBatch` 按序消费并逐条写入。verify 日志显示 1200/1200 完成，服务日志无重复生效写入。
- 结束判定没有单独的 sentinel 消息，而是用最后一页 `next_cursor is None`（存在 spool 中、由最后一条通知引用）作为结束标记；writer 写完最后一页才 `graceful_complete`，reader `dead_end`。保证等价，按 rubric 允许的替代方案判通过。
- 超时与重试：export Step 的 heartbeat/method timeout 95s，`maximum_attempts=8`，`asyncio.timeout(80)` + httpx 75s，async 取消可达；write Step 每批 25 条、method timeout 60s，按文档延迟（<1s）足够。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的优点：Flow 状态只存页号通知，避开了 2M 记录挤满 `maxFlowStateBytes` 的容量问题；ChannelMap 按 page//500 分片限制单个 FIFO 长度；`read != written` 兜底校验；controller 用 request_id 区分不同 branch 的重复启动。
- rubric 未覆盖的风险：spool 是本机 SQLite，按 run_id 键控，worker 必须单主机、同一路径重启（README 已说明），多主机部署或换机会导致 writer 找不到页面而反复重试直到失败；生产应换成共享存储。`records_written` 按 25 条一批推进，可见性粒度略粗但满足需求。
- 若有失败可参考的 skill 指引：不适用（全部通过）。

9/9
