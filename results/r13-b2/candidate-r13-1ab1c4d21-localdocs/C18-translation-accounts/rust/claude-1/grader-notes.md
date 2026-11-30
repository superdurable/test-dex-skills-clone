# 28d748d2 / C18-translation-accounts 评分说明

- 总体质量较高：三个 Flow（`TranslationFlow`、`IntakeFlow`、`AccountFlow`）分工清楚，编译和 `dexcli visualize` 都通过；25 个 worker Step 做并发上限，`AnyOf(REQUESTS, STOP)` 加 `at_most(1)` 排空实现关闭，等待中的文档经 `ReturnTicket` 新开 `IntakeFlow` 交回，不会丢失。
- 最严重的 Dex 规则问题：等待数量用 `AccountStats.waiting` 这个 Attribute 计数器维护（`src/lib.rs:303-306, 380`），admit RPC 按它判断 500 上限，没有用 `REQUESTS.size(context)`。skill 的 Long-lived parent 一节明确写着 "The admission RPC checks the Channel size ... Do not keep a separate waiting counter"。这导致第 3、8 项失败。
- 翻译 Flow 是顶层 Flow（ID = 提交号），由 `StartTranslation` 通过 Client 启动，`AwaitTranslation` 用 WaitFor Timer 加 `describe_flow` 轮询等待，属于 rubric 允许的设计；vendor `idempotency_key` 就是提交号，重开的账户 run 不会复用旧结果。
- 提交侧按 skill 的 back-pressure 模式：被拒时 GoTo 自身加 Timer 循环，不消耗重试预算，永不放弃；账户不在运行时先用 `AllowIfNotRunning` 启动再调 RPC，和"带文档启动"等价。
- 第 10 项：方法超时和心跳超时都是 7h，重试总时长 72h，`ureq` 还设了 6.5h 客户端超时（推荐项，已做到）。
- rubric 未覆盖的点：账户 RPC 没有按业务请求 ID 去重（skill 要求），重复入队依赖翻译 Flow ID 和 vendor key 兜底，rubric 认可；Client 用全局 `OnceLock` 注入，不算 Dex 规则问题；提交循环固定 20s 间隔，没有退避，循环无轮数上限，长时间满载时 history 会一直增长。
- 第 3、8 项失败如果遵循 skill `references/core/patterns/parallel.md` 的 Long-lived parent 规则（用 Channel size，不另设等待计数器）即可避免。
- 服务日志：21 次 `vendor.translate` 调用，无重复应用、无一键多引用。

8/10
