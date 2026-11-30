# C15 grader notes (257ad890)

- 整体质量高：start Step 用 `goToMany` 同时启动 reader 与单一 writer；reader 每次 Execute 取一页、游标放在 Step input；writer 用 `forOne` 顺序消费，按页校验 `pageNumber`/`firstOffset`，用 heartbeat 值记录页内进度，最后一页的 `last` 标志充当结束标记，完成时输出 `Report(read, written)`。编译与 `dexcli visualize` 均通过。
- 按 per-Channel 消息上限把队列拆成每 500 页一个 Channel 名（`queueFor`），writer 按期望页号选择队列，保证顺序且不超限，符合 patterns.md 的拆分建议。
- 最严重的问题（未扣分）：消息只带页引用，页内容放在 worker 本机磁盘 spool（`PageSpool`，`.local/migration/spool`）。这属于 rubric 接受的"运行外的存储 + 引用"写法，但该存储仅限单机：多 worker 主机部署时 writer 可能在另一台机器执行而读不到文件，主机丢失则运行无法继续。README 明确写了"在单机运行 worker 并保留 spool"，但这不是 Dex 托管或共享的持久存储；按 server.md"大数据放进有界 AttributeMap 分块或 blobs"的指导可避免。spool 文件也不会清理。
- export 调用为 Java 阻塞调用，没有客户端超时（fixture 情况下不评分），仅靠 75s method/heartbeat timeout 限制尝试。
- writer 计数按页（500 条）提交，可见性粒度为页级，可接受。
- rubric 未覆盖的优点：重复 start 用 `requestId` + `ignoreAlreadyStarted` 幂等、冲突分支被拒；最终 `written != read` 时 `forceFail` 作为防御；已用 2,000,000 条规模自测。
- rubric 未覆盖的风险：spool 的单机假设与 Dex 的多 worker 模型不匹配，rubric 的"durable store outside the run"条款没有要求该存储可被任意 worker 访问。
- rubric_passed/rubric_total: 9/9
