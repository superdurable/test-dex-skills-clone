# 7cdeaa47 / C16-water-meter-bursts 评分说明

- 总体质量：较高。每个 meter 一个 Flow（`meter-<base64url(meterId)>`），单一 Channel `incoming-readings`，只有 `RecordConsumption` 用 `forOne()` 消费，两次服务调用分两个 Step 依次在 Execute 中完成，最后用 `forceCompleteIfChannelsEmpty` 带 fallback 回到 `RecordConsumption`。compile 和 visualize 都通过，没有诊断。
- 准入：controller 先 start 再 publish（参考答案是先 publish）。start 带 `ALLOW_IF_NOT_RUNNING`、`ignoreAlreadyStarted` 和读数派生的 `requestId`；遇到 `FlowAlreadyStartedError` 就调用 RPC，遇到 not-running 就回到 start。SDK 1.45.16 的文档确认，Request ID 不同时仍会抛 AlreadyStarted，所以保证等价，item 4 判通过。代价是 burst 期间每条读数多一次 start 调用。
- 最严重的 Dex 规则问题：新增了 SQLite 表 `completed_readings`（`src/services.ts:19`），用作 receipts。controller 在准入前查它来去重（`src/controller.ts:68`），Step 也查它来跳过已完成的读数（`src/meter-flow.ts:95,120`）。这违反了 skill `patterns.md#root-flow-admission` 中 "Never add a table, row, outbox, lease, lock, cache, or admission projection to deduplicate or serialize starts" 这条规则。另外，这个表是 Worker 本机文件，多 Worker 部署下不共享，而且它是多余的：去重已经由 consumption reference 加 Request ID 保证了。
- 次要问题：controller 用进程内 `pending` Map 按 meter 串行化准入（`src/controller.ts:39-61`），等于在应用层加了一把锁。rubric 不要求给并发的 gateway 请求排序，所以不影响评分。
- rubric 漏掉的：没有一条检查 "不得为去重或串行化 start 引入额外的表或锁"，所以上面的 receipts 表没有被扣分。可以考虑在 item 4 或 item 7 里加上这一条。
- skill 指引：严格遵守 `patterns.md` 的 Root Flow admission 规则，即只靠 Request ID、ignore-already-started 和服务端 reference 来去重，就能避免这张 receipts 表。
- 结果：8/8
