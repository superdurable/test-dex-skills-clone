# C18 a8d7eaf6 评分笔记

- 整体质量：设计基本正确，几乎照搬 skill 的 long-lived parent 模式：每个账户一个 Flow，25 个 worker Step，admission、close、take 共用 `intake-closed` lock，靠 graceful completion Condition 结束空闲 worker；Translation 是独立的顶层 Flow，ID 来自 submission 号，vendor key 也来自文档。
- 客观结果：compile 记为 fail，但只是因为 agent 把 examples 拷进了 `reference/`，里面 import `dex_examples` 失败；`translation.py` 本身 import 通过，visualize 三个 Flow 都 pass。工作区里留着这些无关拷贝，还有 `.dev-state`、`.dex-blob-cache`、pid 文件，交付不干净。
- 最严重的 Dex 规则问题：Account 的 `StartTranslation`/`ReturnDocument` 在 Execute 里向 Submission 发 `notify_account` RPC。跨 run 的重复投递（README 自己承认存在）会让第二份副本去通知一个已完成的 Submission，RPC 一直失败，耗尽 4 小时默认重试后整个 Account Flow 失败。这时排队的文档的 Submission 正在 `AwaitNotice` 里等，没有超时，会永久挂起，等于文档丢失（no-loss 被破坏）。rubric 没覆盖这条耦合路径。
- 等待翻译完成用 Timer 每 10 秒轮询 `describe_flow`，不是 SubFlow 或 WaitForFlow。这样是 durable 的，但会增加负载，`running` 计数也最多滞后 10 秒。
- 重新打开账户时用空输入启动 Flow，文档靠 Submission 在 10 秒后重新 offer 送进去，不是作为 start input。保证等价，rubric 按等价机制给过。
- rubric 漏掉的好处：Submission 记录 started/returned 状态；controller 提供 translation 的查询、stop、retry；README 如实列出了已知缺口。
- rubric 漏掉的坏处：`AwaitNotice` 没有兜底超时；`notify_account` 失败不应拖垮整个账户 Flow（应把 not-active 当作已处理）。skill core/step.md 里的“给不能永远等待的 Flow 加 Flow timeout”，以及 error-handling.md 里的“对 not-active 结果按契约处理，而不是重试”，照着做就能避免。
- 9/9
