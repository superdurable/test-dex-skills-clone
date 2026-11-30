# C6-print-order / run 13966957 评分说明

- 整体质量高：`PrintOrderFlow` 与参考设计一致（Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`end_branch` 上报，`AwaitAllRenders` 用 `for_all_branches(round)` 等待并 `graceful_complete(summary)`）。compile 和 visualize 均通过，还附带一个带一次瞬时失败的集成测试。
- 加分点：`RenderPhoto` 设置 1 小时 `RetryPolicy`、10 分钟 method/heartbeat timeout，并用 `on_execute_failure_proceed_to(RecordRenderFailure)` 让重试耗尽的照片也上报一次 failed 结果，Join 不会永远等待；订单随后以 `render_failed` 失败而非 `ready`，符合"所有照片渲染完才 ready"。
- 状态读取：`order-status` / `packing-summary` 两个 Attribute 在 `PersistenceSchema` 中声明，controller 用 `get_attributes` 读，另用 `wait_for_flow` 等待结束；Flow 内定义的 `get_order_status` RPC 未被 controller 使用，属冗余但无害。
- 最严重的问题（rubric 未覆盖）：`photo_shop/app.py:21-22` 使用 `AsyncWorker` + `allow_async_handlers=True`，而 `RenderPhoto.execute` 是同步方法并同步调用 renderer。SDK 1.45.17 的 `_async_worker_dispatcher.py:238` 直接在 event loop 上调用 `execute`，`AsyncWorker` 文档要求 handler 不得阻塞。真实渲染耗时数分钟时，同一 Worker 进程内的渲染会串行化，违背"所有照片同时渲染、慢照片不拖住其他照片"。由于 fake 立即返回，在本题中不暴露。应改用同步 `Worker`，或把 execute 写成 `async def` 并 await 异步渲染客户端。
- 次要：controller 的 `wait_for_flow` 长轮询只设 2 分钟，真实数分钟的渲染会抛 `LongPollTimeoutError` 且未重试；`StartPhotoRenders` 中 1..200 校验对 `force_fail` 前写状态 Attribute 合理。
- rubric 遗漏：未检查 Worker 类型与同步/异步 handler 的匹配，也未检查重试耗尽后的分支是否仍会上报（本解答处理正确，参考答案未处理）。
- 可避免该问题的 skill 指引：dex-sdk 的 Python Worker 选择（同步 handler 用 `Worker`，`AsyncWorker` 只配非阻塞的 `async def` handler）；baseline skills 中对此着墨很少，建议补充。

rubric_passed/rubric_total: 11/11
