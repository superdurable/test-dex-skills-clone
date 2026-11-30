# C18-translation-accounts / 4d89d2f4 评分笔记

- 总体：质量较好。没有用 25 个 worker Step 加 Channel，而是一个 `DispatchTranslations` 调度 Step，把 waiting/running 两个列表放在同一个加锁的 `ACCOUNT_STATE` Attribute 里，通过 Client 启动顶层 `TranslationJobFlow`（ID `tr-<submission>`），子 Flow 用 report RPC 回报结果，另有 reconcile Timer 兜底（属于 skill `flow.md` 里 "Child jobs with their own identity" 的 direct-record 变体）。25 和 500 两个上限都是在锁下判断的硬上限；路由用 sha256 mod 4；提交用持久的 Timer 循环重试；compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 4 项）：关闭 intake 时还在排队的文档会让 run 一直停在 `shut_down` 不结束（`account_flow.py:48-52`），这些文档既没有交回 submission 重新提交，也不会自动重试，只有该账户再收到新文档时才会继续处理。另外，如果 close RPC 在 `OpenAccountRun` 执行前到达，`_admit` 会丢掉启动用的那份文档（`account_flow.py:40-41,62`），而 submission 已经记为 accepted。
- rubric 没覆盖的问题（不利）：reconcile Timer 只有在 WAKE 安静 10 分钟后才会触发（`account_flow.py:81`），账户持续收到文档时，丢失 report 的 slot 可能长期不释放；`TranslateDocument` 的 retry 总时长 72h 大于 Flow timeout 48h，超时后不会走失败路由回报（`job_flow.py:58`、`job_flow.py:24`），违反 skill "child 的 timeout 要长于它的 retry budget"；调度 Step 持锁期间做网络调用，offer 和 finish 只能靠锁冲突重试，WAKE 消息也会积压。
- rubric 没覆盖的优点：可以按翻译编号查询、停止、重试（`app.py:93-123`）；offer 按文档 key 去重；vendor 幂等 key 来自文档；轮询放在一个带 heartbeat 的长 Execute 里，符合 skill 的 Polling pattern。
- 避免第 4 项失败可参考的 skill：`references/core/patterns.md` 的 "Long-lived parent"：每个 worker 等 `AnyOf(Requests.ForOne(), Wake/GracefulCompletionRequested)`，关闭后取到的请求通过幂等路径交回提交方，空闲 worker 结束，最后一个分支结束时 run 完成。关闭标志还要保留在首个 Step 之前就已到达的 close（reference 写 `false` 时只在没有值的情况下写）。
- rubric_passed/rubric_total = 8/9
