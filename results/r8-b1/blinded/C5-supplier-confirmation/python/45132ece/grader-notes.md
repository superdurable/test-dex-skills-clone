# 45132ece / C5-supplier-confirmation 评分笔记

- 总体质量高：单个 `AwaitSupplierAnswer` 用 `Wait.any_of` 同时等确认、拒绝、买方取消三个 Channel 和 48h `Timer`；`execute` 先查 `has_timer_fired` 再按确认优先的顺序查 Channel 结果，只写一次 `OUTCOME`；确认分支在独立 Step `HandOffToFulfilment` 用 `po_id` 调履约；controller 用 `start_flow` / `invoke_rpc` / `get_attributes`，`wait_for_flow` 在 demo 中使用。compile 和 visualize 均 pass。
- 已核对 dex-python-sdk 1.45.17 已发布 wheel：`context.flow_started_at`、`StepOptions.execute_lock_attributes`、`Timer.by_duration(condition_id=)`、`AsyncClient.skip_timer`、`RpcLockConflictError`、`FlowClosingError`、`FlowNotActiveOrNotFoundError` 都存在，没有虚构 API。
- 最严重的 Dex 规则问题：无。RPC 只发布 Channel 并在与 Execute 共用的 `OUTCOME` 锁下读状态拒绝迟到答复，没有写结果、没有外部调用。
- 小瑕疵（rubric 未覆盖）：RPC 的截止判断用 `flow_started_at + 48h`，而 Timer 从 wait 开始计时，两者有极小偏差（只会让临界点的答复被拒，不会改变结果）；`OUTCOME` 写入前两次答复都可能被发布，优先级靠 `any_of` 顺序（定义 (b)）保证，不是一个严格的回复窗口。
- 小瑕疵：`HandOffToFulfilment` 重试 5 次耗尽后 Flow 会失败，已确认订单没有补偿或人工处理路径；README 断言 "Dex picks a ready Timer first" 未经文档证实，但代码不依赖它（execute 自己先查 Timer）。
- RPC 加锁导致 controller 需要对 `RpcLockConflictError` 退避重试，已实现；这是合理代价。
- rubric 漏掉的好做法：start 用稳定 `request_id` + `ignore_already_started` 保证幂等；`get_state` 在 Flow 关闭后仍可读；提供 `force_deadline`（`skip_timer`）用于测试超时分支。
- 没有失败项，无需指向 skill 指引。

rubric_passed/rubric_total: 13/13
