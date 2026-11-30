# daa37d48 / C6-print-order 评分笔记

- 整体质量高：设计与参考答案同构（Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`end_branch` 上报结果，`PackOrderStep` 用 `for_all_branches` 等待后构建 `PackingSummary` 并 `graceful_complete`）。compile 与 visualize 均通过，无诊断。
- 服务调用正确：真实调用 `DEX_TEST_SERVICES_URL` 的 `/render/photos`，未写替身；调用在 async `execute` 中，用 `httpx.AsyncClient`，可响应 Python async 取消；另设 5m30s 客户端超时。services-log 显示注入的 2 次 `unavailable` 被重试后成功，`applied_more_than_once` 为空，未重复渲染其他照片。
- 时间预算：`execute_method_timeout` 与 `heartbeat_timeout` 都是 6 分钟，覆盖 5 分钟的静默调用（比参考的 10 分钟余量小，但满足 rubric）；`RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(RenderFailed)` 作为失败路径。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：controller 读状态只读 `ORDER_STATUS` Attribute，未读 run status（describe），默认值为 "rendering"；若 run 因 Attribute 未写到的原因结束（例如被外部 stop 或超时），staff 会看到过期的 "rendering"。补一次 describe 可避免。
- 其他：`RenderFailed` 一张照片失败即 `force_fail` 整个订单，需求未规定失败行为，可接受；Flow ID 直接用订单号（无前缀），符合"由订单号派生"；start 使用 `request_id` + `ignore_already_started` 做幂等启动，是加分项。
- 注释 "Rendering is a pure function of the photo" 的幂等前提依赖服务 `key_fields`（order_number, photo_id），与 SERVICES.md 一致。

11/11
