# C13 cee4c9e9 评分说明

- 整体质量高：`BeginDigitization` 用 `Join.fork` + `go_to_many` 同时启动两个分支，每个 box 一次 Execute，box 号放在 Step input，service 引用为 `<flow_id>:ocr|color:<box>`，`AwaitDigitization` 等两个分支都 `end_branch` 后才 `graceful_complete`。
- 停止设计比参考更强：`AdmitOcrBox`/`AdmitColorBox` 是短的准入 Step，和 `stop_digitization` RPC 共享 `stop-requested` 的 execute lock，在下一个 box 开始前检查；暂停 Step 的 WaitFor 同时等 stop Channel 和 1 分钟 Timer，停止时能提前唤醒。
- 最严重的 Dex 规则问题：`RecognizeBox`/`CorrectBox`（digitization.py:73,109）没有 `StepOptions`，5-20 分钟的静默调用会撞上默认 1 分钟 `heartbeat_timeout`，健康的 box 被判超时并重试，且没有 `execute_retry` 上限（第 11 项 fail）。
- 遵循 SDK/skill 的指引（StepOptions 文档：静默外部调用必须在 heartbeat_timeout 内完成或期间上报 heartbeat；长调用设置 `execute_method_timeout`、`heartbeat_timeout` 和有界 retry）即可避免。
- rubric 未覆盖的好处：controller 用 `request_id` + `IdReusePolicy.DISALLOW` 做幂等启动，RPC 遇 `RpcLockConflictError` 有重试；Admit 写入 `done = box-1` 的计数正确。
- rubric 未覆盖的小问题：两个 Admit Step 都锁 `stop-requested`，两分支在准入时会互相排队（很短，可接受）；分支已结束后 stop 发布的 Channel 消息不会被消费（无害）；没有为 service 持续失败设计失败路径（prompt 未要求）。
- rubric_passed/rubric_total: 10/11
