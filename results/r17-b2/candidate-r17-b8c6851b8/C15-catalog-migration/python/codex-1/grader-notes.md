# c217bf79 / C15-catalog-migration 评分笔记

- 总体：质量较高。GoToMany 让读和写同时进行；读每次 Execute 取一页，页内容先存进 SQLite `PageSpool`（外部存储替身，按 `(run_id, page_index)` 幂等），cursor 放在 `EXPORT` Attribute 里随 decision 一起提交；只有一个写分支按 `WritePosition` 顺序写入，带 `record_number`；超时设置合理（90s heartbeat/method，httpx 异步调用加 `asyncio.timeout`）；controller 完整。服务日志显示 2400 次 applied 写入，全部按顺序，21 次 duplicate，没有重复 apply。
- 最严重的 Dex 规则问题：写分支不靠 Channel 上的数据和结束标记，而是靠 1 秒 Timer 轮询读分支的 `EXPORT` Attribute（`flow.py:132-135`），并据此判断是否完成（`flow.py:161-171`）。读分支只在自己 snapshot 里 `PAGE_READY.size()==0` 时才发 doorbell（`flow.py:120-121`），并发的 `for_one` 消费它看不到，所以唤醒可能丢失；代码在 `flow.py:134` 的注释也承认要靠 Timer 兜底。这违反了 skill 规则「Only Conditions wake a waiting Step: an Attribute write does not」（SKILL.md「Conditions and Channel messages」）。正确做法：把记录（或页引用）发到 Channel，最后在同一个 Channel 上发结束标记。
- 代价：读分支一页最多要一分钟，写分支追上时大约每秒一次 Step execution；4000 页时 history 会很大。
- rubric 没覆盖的：`PageSpool` 是本地 SQLite 文件，只有同一台机器上的 Worker 能读到；写 Worker 换机器后会抛 `Committed export page ... missing` 并一直重试。另外，spool 把页面数据放在 Flow 外，正好避开了 rubric 提到的 `maxFlowStateBytes` 容量问题（不计分）。
- 第 1、3 项按评分规则 2 判通过：交接机制不同（spool 加 Attribute，Channel 只发 bool doorbell），但读不等写、写严格有序的保证都满足。等待和完成的问题在第 5 项扣分，不重复扣。
- 第 5 项失败的原因：没有遵循 Drain internal Channels 模式（`references/core/patterns/channels-and-updates.md#drain-internal-channels`：读完后在同一 Channel 发 end marker，写分支收到标记才完成），也没有遵循上面那条唤醒规则。
- 客户端超时：Python 异步 httpx，取消可以传到调用，不需要额外说明。

8/9
