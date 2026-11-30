# 6a59ee0e / C18-translation-accounts 评分说明

- 整体质量高：三个 Flow（`SubmissionFlow`、`AccountFlow`、`TranslationFlow`）分工清楚，编译和 `dexcli visualize` 都通过；翻译作为顶层 Flow，由账户 worker 通过 Client 用稳定 Flow ID（translation number）启动，并用 `FINISHED` ChannelMap + Timer 对账（`describe_flow`）持久等待，符合 rubric 第 1 条允许的第二种设计。
- 关闭 intake 的做法正确：`CloseIntake` 与 `OfferDocument` 同锁；`CloseIntakeStep` 返回 `graceful_complete`，空闲 worker 用 `AnyOf(REQUESTS.for_one(), graceful_completion_requested())` 结束；SDK 文档确认 Channel 先于 graceful completion 被选中，所以忙碌 worker 回来后会把剩余文档经 `ReturnRequest` 交还为新的 `SubmissionFlow`，不会丢文档。
- 被拒后的重试用持久 Timer 循环（`PauseBeforeOffer`），不是 Step retry；skill 明确偏好"not ready 用普通循环而不是 retry"，判为等价通过。
- 最严重的 Dex 规则问题（未扣分）：`OpenIntake` 无条件写 `intake-closed = false`（`account.rs:115`），且不加锁；若 close 在新 run 的第一个 Step 前到达，关闭会被覆盖，之后 offer 被接受、可能启动新翻译，甚至在最后一个 worker 因 graceful 请求结束时丢掉刚发布的文档。参考答案第 6 条只在未设值时写 false。窗口很窄，rubric 未单列，故第 4 条仍判通过。
- `visualize` 的 `locked_method_external_call` 警告是误报：`HandleRequest` 在锁内只做 Attribute 写和路由，Client 调用都放在后续未加锁的 Step（符合 skill "decide under the lock, call in the next unlocked Step"）。
- rubric 没覆盖的问题：`retry_translation` 复用同一 translation number，vendor 幂等键也相同，对真实 vendor 重试可能直接拿回旧的失败任务；`ReturnRequest` 交还文档后原 submission 仍显示 `accepted`，客户看到的状态不准确；对 vendor 的轮询循环和 offer 循环会让历史持续增长（未做上限）。
- rubric 没覆盖的优点：offer 处理了 `RpcLockConflict` / `FlowClosing`；启动用 request ID + `ignore_already_started`，SDK 文档确认不同 request ID 仍返回 `FlowAlreadyStarted`，因此抢启动不会误判为已接收。
- 可避免上述问题的 skill 指引：dex-app-builder 关于"RPC 与 Step 共享锁时，在锁下检查已提交的状态"的规则，以及 core/attribute.md 中锁与 RPC 冲突的说明，用于 `OpenIntake` 的条件写入。

9/9
