# b41b45a1 / C13-archive-digitization 评分笔记

- 整体质量高：`StartDigitization` 用 `go_to_many` 启动 OCR 和调色两条独立分支，每条分支拆成 `AdmitXxxBox`（冷却 Timer 或停止 Channel 的 WaitFor，加锁检查停止）和 `RecognizeBoxText`/`CorrectBoxColor`（处理一个 box），每 box 一次 Step 执行，两条分支都以 `graceful_complete` 结束。compile 和 visualize 均通过。
- 停止设计比参考答案更强：RPC 与 Admit Step 共享 `OCR_STOP`/`COLOR_STOP` 的 Attribute lock，保证"已准入的 box 一定做完、未准入的不再开始"，并用 Channel 唤醒冷却等待。
- 最严重的 Dex 规则问题（item 11 失败）：box 的 5-20 分钟处理被建模成 WaitFor 里的 durable Timer（`OCR_DURATION`/`COLOR_DURATION`），stub 立即返回。真实服务调用会在同步 Execute 里沉默 5-20 分钟，而 `RecognizeBoxText`/`CorrectBoxColor` 没有设置 `StepOptions` 的 heartbeat timeout，也没有 heartbeat，默认 heartbeat timeout 会让健康的 box 超时重试。这个 Timer 在生产中还会给每个 box 平白增加 5-7 分钟延迟。
- 同步 Python Execute 无法观察取消，服务调用也没有 client 端超时（推荐项，不计分）。
- item 7 判通过但偏弱：stub 收到 `Box(collection_id, number)`，按服务区分 kind，Flow ID 与 collection_id 一一对应，属于稳定的 business key；但代码和 README 都没有把它明确当作 idempotency reference 传给服务（README 只说"stubs have no side effects"）。
- rubric 未覆盖的点：`IdReusePolicy.DISALLOW` 让同一 collection 永远只能数字化一次（README 有说明，属业务取舍）；`request_id` 含 box_count，能识别不同输入的重复启动，这点做得好；controller 对 `RpcLockConflictError` 做了有界重试。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md:308` "Silent calls need a higher heartbeat timeout"，以及 `references/core/step.md` 的 Time bounds；外部服务应作为 Execute 内的调用建模并设置时间预算，而不是用 Timer 模拟时长。idempotency 方面可参考 `references/core/step.md:220`，显式把 Flow ID、kind、box 编号组成的 key 传给服务。

rubric_passed/rubric_total: 10/11
