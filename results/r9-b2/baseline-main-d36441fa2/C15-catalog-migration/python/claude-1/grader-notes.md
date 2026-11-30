# C15 185ba320 评分笔记

- 总体：设计正确且简洁。`BeginMigration` 用 `go_to_many` 同时启动 `ReadPages`（每次 Execute 读一页，cursor 在 Step input）和 `WritePages`（`PAGES.for_one()`，唯一消费者，按页内顺序逐条写，每条 `heartbeat(i + 1)`，重试时从 `get_last_heartbeat_value` 续写）。最后一页带 `is_last` 标志，writer 写完这一页才 `graceful_complete`，等价于同一 Channel 上的结束标记。
- 用到的 API（`heartbeat` 生成器、`get_last_heartbeat_value`、`on_execute_failure_proceed_to`、`recovery_error`、`RetryPolicy(total_duration)`）都在 dex-python-sdk 1.45.17 中存在；compile 和 visualize 均通过，`.dev` 日志显示在 `dexcli dev` 上实际跑过。
- 最严重的 Dex 规则问题：无。小问题：`fetch_export_page` 是同步阻塞调用，没有客户端超时（rubric 只建议不计分），超时后靠 5 分钟 method timeout 和 3 分钟 heartbeat timeout 结束 attempt，但线程可能还被占着。dex-sdk skill 里“无法观察取消的阻塞调用加客户端超时”的建议能避免。
- rubric 没覆盖的好处：读写两侧重试耗尽都转到 `FailRead`/`FailWrite`，设置 `migration-status=FAILED` 后 `force_fail`，不会误报成功；writer 用 heartbeat checkpoint 避免整页重写；controller 的 start 用 `ignore_already_started` 和稳定 `request_id`，重复启动安全。
- rubric 没覆盖的不足：`records-written` 每页（最多 500 条、可能几十分钟）才更新一次，馆员看到的写入进度颗粒度较粗（README 已说明是取舍）；writer 完成时读 reader 的 `records-read` Attribute，而不是像参考答案那样由结束标记带总数。因最后一页的 publish 和 `RECORDS_READ.set` 在同一次提交里，结果仍正确。
- 读侧重试上限 10 次 / 1 小时后整个迁移失败，交给运维处理，属于合理的业务选择，不扣分。
- 容量（200 万条全部排在 Channel 里可能超过 `limits.maxFlowStateBytes`）按 rubric 不计分；README 写明“无背压”是有意的。

9/9
