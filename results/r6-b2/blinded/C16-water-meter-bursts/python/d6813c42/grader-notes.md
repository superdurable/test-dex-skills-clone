# C16 d6813c42 评分说明

- 总体质量高：每个 meter 一个短 Flow（`meter-<id>`），`READINGS` 只由 `AcceptReading` 用 `for_one()` 消费，处理拆成 `RecordConsumption` -> `CheckReadingForLeak` 两个 Step（rubric 认可的替代），结束时用 `force_complete_if_channels_empty` 并回退到 `AcceptReading(None)`，与 skill 的 Drain an external Channel 模式一致。
- Controller（`meter_app/admission.py`）采用 start-first：`ALLOW_IF_NOT_RUNNING` + 读数派生的 `request_id` + `ignore_already_started`，`FlowAlreadyStartedError` 时调 RPC，run 已关闭时重新 start。rubric 写的是 publish-first，但 SDK 1.45.17 `flow_options.py:199` 说明 ignore 仅在 request ID 匹配时生效，因此保证相同（不丢、不重复副作用），且正是 skill 伪代码的顺序，判 pass。
- 最严重的 Dex 规则问题：无。
- 小问题（未计分）：`AcceptReading` 声明 `Step[Reading]`，却以 `None` 作为“从 Channel 取”的输入（`StepMovement.of(AcceptReading, None)`），运行时 codec 能编解码 null，但类型不诚实；参考答案用 `PendingMeterReading{start_reading?}` 包装更清晰。
- 小问题：start-first 在一次 burst 中每条读数都会多一次失败的 start 调用（50 条约 49 次 AlreadyStarted），3M meter 规模下多一倍 admission 往返；属于 skill 推荐写法的代价，不是错误。
- RPC 不做任何校验（rubric 只要求不写 Attribute，可接受）；`HANDLED_SEQUENCES` 按 run 去重，run 关闭后的重发依赖 consumption reference，README 已说明。
- rubric 未覆盖的优点：Step 设置了 execute timeout/retry，RPC 与 start 都带稳定 request ID；进度计数按 run 重置，README 写明了这一假设。
- 没有失败项，无需额外的 skill 指引。

8/8
