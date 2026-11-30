# dfda9201 / C16-water-meter-bursts 评分笔记

- 总体质量高：每个 meter 一个 Flow ID（`meter_flow_id` 对 meter_id 做 sha256），首条读数作为 start input，后续读数经 transactional RPC `enqueue_reading` 发布到 `READINGS`，`RecordConsumption`（`for_one()`）唯一消费，`CheckForLeak` 计数后用 `force_complete_if_channels_empty` 关闭，fallback 回到消费 Step，静默 meter 不留任何运行。
- controller 采用 skill 中 drain 模式的 start-first：`ALLOW_IF_NOT_RUNNING` + `request_id=start:<seq>` + `ignore_already_started=True`；遇 `FlowAlreadyStartedError` 用 `describe_flow` 拿 run_id 后 pinned `invoke_rpc`（`request_id=enqueue:<seq>`），遇 `FlowClosingError`/`FlowNotActiveOrNotFoundError`/`FlowNotFoundError` 重新 start。rubric 写的是 publish-first，但按评分规则这是保证相同的正确设计，已核对 SDK 1.45.17 `flow_options.py` 中 `ignore_already_started` 仅在 request ID 相同时返回已有 run，其他情况仍抛 `FlowAlreadyStartedError`，所以不会丢读数。
- 最严重的 Dex 规则问题：无。签名均已对照 SDK 源码核对（`invoke_rpc(..., run_id=, options=)`、`force_complete_if_channels_empty(output, fallback, *channels)`）。
- 小瑕疵（不计分）：每次 AlreadyStarted 多一次 `describe_flow` 往返；controller 内的进程内 per-meter `asyncio.Lock` 只在单实例 controller 下有效，README 已说明假设 gateway 把同一 meter 路由到同一实例；`start:` request ID 不含 meter_id，但 request ID 按 Flow ID 作用域，不影响正确性。
- rubric 未覆盖的优点：RPC 重试带稳定 request ID 并 pin 到 run，run 在接受后关闭时仍能拿到已记录的 RPC 回复；20 秒整体超时后抛 `AdmissionUnconfirmed` 让 gateway 重发同一读数，不吞错。
- rubric 未覆盖的风险：一条通过 RPC 进入某 run 的读数在该 run 完成后被重发，会开新 run 再处理一次（consumption 引用使其无害，计数重复），rubric 第 5 条明确允许。
- 无失败项，无需引用额外 skill 指导。

rubric_passed/rubric_total: 8/8
