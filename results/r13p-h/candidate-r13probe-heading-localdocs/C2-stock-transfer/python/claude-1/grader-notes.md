# de1f0a12 / C2-stock-transfer 评分笔记

- 整体质量高：`CheckStock` 先读库存，四个阶段各占一个 Step，各自 1 小时 `RetryPolicy(total_duration)`，耗尽后 `on_execute_failure_proceed_to(Compensate)`；`Compensate` 按逆序撤销四个阶段，有 1 天预算，再耗尽就进 `MarkReversalIncomplete`。
- 引用 `<transfer_id>:<stage>` 和 `<transfer_id>:reverse:<stage>` 跨重试和 Worker 重启都稳定，每个操作各不相同；`services-summary.json` 里 `applied_more_than_once` 为空，`timeout_after_apply` 之后的重复请求被服务识别为 duplicate。
- 状态用 `status` Attribute：start 时通过 `with_attribute` 设成 `in_progress`，之后可能是 `completed`/`refused`/`failed`，四个值都能区分；controller 用 `get_attributes` 读取同一个 Flow ID。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败，8 个 Step 都缺少 `# dex:group` 和 `# dex:explanation` 指令（16 个 error）。这是客观检查项，rubric 没有覆盖。按 skill 里 FDG 2.0 的规则（每个 Step 声明一条 `dex:group` 加一条 `dex:explanation`）写，并在交付前跑一次 `dexcli visualize`，就能避免。
- rubric 没覆盖的优点：库存检查本身也配了 1 小时重试，耗尽后路由到 `FailTransfer`（什么都没改就标记 failed）；撤销本身失败时有兜底 Step；controller 的 start 用 `request_id`、`ignore_already_started` 和 `IdReusePolicy.DISALLOW`，重复提交是幂等的。
- rubric 没覆盖的小问题：失败用的是 `graceful_complete(FAILED)`，不是 `force_fail`，run 状态显示 completed，失败只能从 Attribute 看出来（rubric 允许）；无效请求（数量 <= 0、源和目的相同）也记成 refused，这是作者自己加的假设，已在 README 里写明。
- 没有 `pyproject.toml` 或 `requirements.txt`，版本只写在 README（`dex-python-sdk==1.45.17`）。1 小时和 1 天这两条失败路径没有端到端跑过，README 里如实说明了。

rubric_passed/rubric_total: 14/14
