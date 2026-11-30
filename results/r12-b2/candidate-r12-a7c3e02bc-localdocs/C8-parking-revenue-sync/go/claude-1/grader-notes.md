# C8-parking-revenue-sync / 82fbf99b 评分笔记

- 总体质量高：一个 `SyncAgreementFlow` 对应一份协议，`awaitNextExport` 用锚定 `Due` 的 durable Timer 加 run-now / skip 两个 Channel 做 `AnyOf`，触发时 `GoToMany(bookExport, awaitNextExport)`，导出时间不会推移节奏；最后一次不再开新的等待，所有分支都以 `GracefulComplete` 结束，所以还有失败导出等运营决定时 Flow 不会结束。
- 精确一次：`bookExport.Execute` 用 `<flowId>/export-<n>` 作为 ledger reference，重试和运营重试都不会变；`ExecuteRetry` 设了 3 次，`TotalDuration` 12h，`ExecuteFailure` 转到 `recordExportFailure`，用 `RecoveryError().Detail` 记下原因。
- 人工恢复：`FailedExportDecisions` 是按导出编号分 key 的 ChannelMap；`DecideFailedExport` 持有单例锁 `DecisionLock`，在同一次提交里检查 `state==failed`、publish、改成 `*-requested`，同一个失败导出最多只接受一个决定。这和 skill 的"单例协调锁"写法一致，与 reference 的实例锁保证相同。
- 完成数和等待列表由只读 RPC `GetStatus` 从各导出的记录现算，没有多个 Step 共写的计数器，不会丢更新，所以 item 9 判为等价通过。
- 最严重的 Dex 规则问题（不扣分）：`ExecuteMethodTimeout` 正好是 2h，业务上限也是 2h，没有余量，2 小时的导出可能刚好超时、白白耗掉一次重试（reference 用 2.5h）。`export-records` 有多个 Step 和 RPC 写入却没有声明锁要求，visualize 报了 `lock_requirement_not_declared` 警告。实际各 key 的写入是串行的，不会出错，但应当声明或说明。
- rubric 漏掉的点：Timer 触发时如果正好有一个 run-now 留在 Channel 里，它会让下一次导出立刻执行；`awaitNextExport` 的 cutoff 用 `time.Now()`，Execute 重试时窗口终点会变（每个 key 只提交一次，影响很小）。好的方面：skip 时保留 `WindowStart`，把这段收入并入下一个窗口；RPC 会拒绝重复请求和最后一次之后的请求。
- 按 skill 的 Step 选项指导（method / heartbeat timeout 要留出余量）和 attribute.md 的锁规则（共享 map 有多个写入者时声明锁），上面两处警告都能避免。

12/12
