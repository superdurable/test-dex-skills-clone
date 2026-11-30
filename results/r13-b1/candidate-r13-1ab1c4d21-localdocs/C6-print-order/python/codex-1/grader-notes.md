# 2cb6885d / C6-print-order 评分说明

- 整体质量高：`DispatchOrder` 用 Join `fork` 按照片数量启动分支，`RenderPhoto` 在 async Execute 中调用提供的 render service，`PackOrder` 用 `for_all_branches` 等待后生成 summary 并 `graceful_complete`；compile 和 visualize 均通过，agent 自测 200 张照片的 run 已 COMPLETED，services-summary 无重复 apply。
- 最严重的 Dex 规则问题（第 10 项失败）：`print_order.py:151-160` 以 `context.flow_started_at + 1h` 为截止（锚点是 Dex 时间，可接受），但用 `asyncio.timeout(min(remaining, 310s))` 包住调用，`remaining` 由 Worker 本地 `datetime.now()` 算出；截止前几分钟开始的 render 会被中途取消，丢掉 retry budget 本应允许的结果。`remaining <= 0` 时直接以失败结束分支，属于“截止后不再发起新尝试”的等价 guard，仅记录不扣分。
- 时间预算：method timeout 与 heartbeat timeout 都是 5m30s，覆盖 5 分钟的静默调用；httpx client timeout 5m10s，async 调用可被取消，符合第 5 项。余量只有 30 秒，偏紧但合格。
- rubric 未覆盖的优点：失败路由 `on_execute_failure_proceed_to(ReportRenderFailure)` 让耗尽重试的照片也向 Join 报告，订单进入 `failed` 并列出照片 ID；start 用 `request_id` 和 `IdReusePolicy.DISALLOW` 防止同一订单号重复或篡改；发送 `Idempotency-Key`。
- rubric 未覆盖的瑕疵：Flow ID 用 order_number 的 sha256 而非明文，可读性差；README 允许同一 photo_id 出现在多行，但 service 的 key_fields 是 (order_number, photo_id)，重复行可能被服务端去重成同一 render；订单失败时 `force_fail`，summary 不作为输出。
- 若遵循 skill 中“retry budget 用 Step retry policy 的 total duration 加 failure route，不在 Execute 里自己按时钟截断正在运行的尝试”的指导，第 10 项可避免失败：去掉 `asyncio.timeout` 中的 `remaining`，只保留固定的单次调用超时。

10/11
