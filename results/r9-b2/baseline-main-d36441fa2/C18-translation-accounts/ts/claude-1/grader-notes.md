# 0b955ca8 / C18-translation-accounts 评分笔记

- 整体质量高：每个账户一个长期 VendorAccountFlow，固定 25 个 HandleRequest worker 从 waitingDocuments 取文档；RPC 在 500 时拒绝；sha256 % 4 路由；每个文档一个 DocumentSubmissionFlow，用持久 Timer 循环无限重新提交；账户不在运行时把文档作为启动输入重新打开账户（ALLOW_IF_NOT_RUNNING）。
- 翻译是顶层 TranslationFlow（Flow ID = tr-<submission>），账户通过 Client 启动它，并用 ChannelMap 回报加 60s 对账 Timer 持久等待。这是 rubric 允许的替代设计，避开了 SubFlow ID 跨 run 复用的问题；vendor key 来自文档编号加 runId。
- 关闭：closeIntake 与 submitDocument 共用 intakeClosed 锁；CloseIntake 返回 gracefulComplete，空闲 worker 用 GracefulCompletion.requested() 结束，剩余文档经 ReturnRequest 交给新的 submission Flow。这是已发布 SDK 的正确机制，与参考答案的每 worker 通知等价。
- 最严重的 Dex 规则问题：`dexcli visualize` 三个 Flow 文件共 13 个 error 未修就交付（`const { directory } = this` 解构、`this.vendor(...)` 调用字段函数、`context.channelSize(...)` 而不是 `waitingDocuments.size(context)`；GracefulCompletion.requested() 属于分析器尚不支持的写法）。违反 dex-app-builder SKILL.md:280「交付前修掉每个 visualize error」；照做就能避免。rubric 没有覆盖这一项。
- rubric 未覆盖的其他问题：TranslateDocument 在 execute 里阻塞数小时，heartbeatTimeoutMs 也设为 6 小时，Worker 崩溃后要 6 小时才能发现（self-check.md:33 建议改用 heartbeat，而不是放大超时）；OfferToAccount 在 Step 内用内存 sleep 循环重试 RpcLockConflictError 最多 20 次（时间短，可以接受）；对账路径释放 slot 后，ChannelMap 里的过期回报不会被消费。
- rubric 未覆盖的优点：controller 提供按翻译号查询、停止、重试；start 和 RPC 都用稳定 requestId 配 ignoreAlreadyStarted 做幂等；verify.mjs 实测到 25 个并发 vendor 调用。
- rubric_passed/rubric_total: 9/9
