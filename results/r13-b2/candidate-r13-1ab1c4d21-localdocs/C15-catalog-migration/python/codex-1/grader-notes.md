# a58f5f57 / C15-catalog-migration 评分笔记

- 总体：结构清晰，reader/writer 用 `go_to_many` 并行，按页读取、按位置顺序逐条写，写入带 `record_number`，计数分 Attribute 各写各的，controller 完整；服务日志无重复 applied。
- 最严重的 Dex 规则问题：没有用 Channel 和 end marker 做 drain，writer 在 `WaitForExport`（`migration.py:157-162`）用 1 秒 Timer 轮询自身 Attribute 计数，追上 reader 时（每页最长 1 分钟）会产生大量空转 Step；完成条件是计数相等（rubric 第 5 项明确判为 fail）。
- 交接改为本地 SQLite spool（`catalog_io.py:96-173`）+ `export-progress` Attribute，按外部存储规则可接受，且顺带避开了 `maxFlowStateBytes` 容量问题（rubric 未计分，算加分点）；但 README 要求单 Worker 主机本地盘，多 Worker 或换主机会丢 spool，这一部署限制 rubric 没覆盖。
- 游标放在 Attribute 而非 Step input；因 Attribute 与 decision 一起提交、spool 按 page_number 去重，重试/重启仍能续读，判同等保证。
- 超时：export Step 方法与心跳超时 90s（>1 分钟），httpx async 调用可被取消且有 70s 客户端超时；writer 每条写后 heartbeat，并用 last heartbeat 值续写，设计细致。
- 客观检查：compile 记为 fail，visualize skipped（`flowFiles` 为空）；推测是 harness 安装时 flat layout 多个顶层模块且无 `build-system`，导致打包发现失败，代码本身在 `.verify/` 下有 worker 跑通记录与 visualize 输出。rubric 只按代码评分，未因此扣分。
- 如果遵循 skill `patterns/channels-and-updates.md` 的 "Drain internal Channels"（ReadPages 发布页或页引用 → PublishEndMarker → WriteRecords `ForOne`，遇 marker 才 `gracefulComplete`），就能去掉 Timer 轮询并通过第 5 项；可保留 spool，只把页引用发布到 Channel。
- `timer.md` / `step.md` 也指出 Timer 轮询用于等待外部系统，同一 Flow 内分支间的交接应走 Channel Condition。

rubric_passed/rubric_total: 8/9
