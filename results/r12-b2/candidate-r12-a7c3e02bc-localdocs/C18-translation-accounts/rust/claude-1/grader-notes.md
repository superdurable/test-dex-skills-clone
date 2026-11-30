# 626c61cb / C18-translation-accounts 评分笔记

- 整体质量较高：三个 Flow（SubmissionFlow、AccountFlow、TranslationFlow）职责清晰，AccountFlow 基本照 skill 的 Long-lived parent 骨架实现（25 个 worker slot、`INTAKE_CLOSED` 共享锁、`AnyOf(REQUESTS.for_one(), graceful_completion_requested())`、ReturnRequest 交还排队文档、CloseIntake 走 `graceful_complete`）。编译与 `dexcli visualize` 均通过（只有 start input 的 warning）。
- 翻译任务采用顶层 Flow（Flow ID = translation number），由 worker Step 通过 Client 启动，用 `ENDED` ChannelMap 通知加 20 s Timer 对账（`describe_flow`）持久等待，属于 rubric 允许的第二种设计；vendor 幂等键来自文档的 translation number，重开的账户 run 不会复用旧结果。
- 最严重的 Dex 规则问题（item 6 失败）：`OfferToAccount` 每次重试都用固定的 RPC request ID `offer-{flow_id}`（submission.rs:87-91）调用加锁的 `SendDocument`。按 Server 文档，加锁 RPC 对已记录的 request ID 直接回放记录的回复，包括 `Admission::Full`。所以一旦被拒，后续重试在同一账户 run 内只会拿到回放的 Full，直到该 ID 被挤出 1000 个 request ID 窗口或 run 结束；名额空出后只有新提交能进入，被拒文档长期饥饿，"稍后自动重新提交"实际上没有发生。skill `core/rpc.md` 的 "Retries and request identity" 明确写了：拒绝之后的业务重试是新的逻辑调用，要用新的 request ID；照做（例如每次 attempt 用新 ID，或把 attempt 编号放进 ID）即可避免。
- 同类小问题（rubric 没覆盖）：`open_account` 的 Start Request ID 固定为 `open-{submission flow id}`（submission.rs:146）。同一个 submission 第二次需要重开账户时，这个 ID 会回放它上一次的 start，什么都不启动，只能等别的 submission 去重开。skill `core/flow.md` 说"有意的重开是新的 start 请求，用新的 Request ID"。
- rubric 没覆盖的其他点：AwaitTranslation 每 20 s 一轮 Timer 循环，25 个 slot 会让长期存活的账户 run 的历史持续增长（每小时约 4500 次 Step 执行），对一年四季运行的账户不理想；OfferToAccount 在 Execute 内用 `thread::sleep` 重试锁冲突（最多 5 次、每次 100 ms），影响不大。重复入队的同一文档会占两个 slot、`translating` 多计一次，属于可接受的小偏差。
- 做得好的地方：关闭时排队文档以新 SubmissionFlow 交还，ID 带 `run_id`，不会重复交还也不会丢失；StartTranslation 处理 `FlowAlreadyStarted` 时记录 rejected，不等待也不停止别人的 run，符合 skill 的 start identity 规则；运维的停止和重试都经过账户的等待列表，25 的上限仍然成立。
- rubric_passed/rubric_total: 8/9
