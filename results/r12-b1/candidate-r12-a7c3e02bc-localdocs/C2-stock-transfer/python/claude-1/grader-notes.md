# 471848ea / C2-stock-transfer 评分说明

- 总体质量高：每个 stage 一个 Step，`RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to` 路由到 reversal；reversal 拆成四个 Undo Step，每个 1 day，从失败的 stage 本身开始倒序撤销（考虑了"超时但已生效"的情况），与参考答案的 no-op undo 设计等价。
- 每个操作的 reference 为 `<transfer_id>:<stage>` / `<transfer_id>:undo-<stage>`，跨重试与 Worker 重启稳定且互不相同；无 clock、random。
- 状态用 `transfer-status` Attribute（加 `transfer-detail`），start 时 `with_attribute` 写入 `in_progress`，controller 用 `get_attributes` 读取；refused 与 failed 可区分。
- 核对了 dex-python-sdk 1.45.17 源码：`StepOptions.execute_method_timeout/heartbeat_timeout`、`RetryPolicy.total_duration`、`StartFlowOptions(ignore_already_started, request_id).with_attribute`、`Client.get_attributes`、`wait_for_flow` 均存在且用法正确；工作区有 `.dex-blob-cache`，说明作者实际跑过 demo。
- 最严重的 Dex 规则问题：无。
- 设计上的小瑕疵（rubric 未覆盖）：某个 Undo Step 耗尽 1 day 后直接跳到 `MarkFailedReversalIncomplete`，不再尝试剩余的 undo，可能留下更多未撤销的 stage；reversal 期间状态仍显示 `in_progress`，直到最后才变 `failed`。
- 另一个小瑕疵：每个 Undo Step 各有 1 day 预算，整个 reversal 最长可达约 4 天（rubric 接受拆分方案，不扣分）。
- rubric 未覆盖的加分点：库存检查本身 1h 不可用时走 `MarkFailedNothingDone`（failed 且未改动任何东西）；`quantity <= 0` 也拒绝；重复 start 用稳定 `request_id` + `ignore_already_started` 去重；提供了故障注入脚本 `check_failure.py` 验证 reversal。
- rubric 未覆盖的减分点：没有 `pyproject.toml`/`requirements.txt`，SDK 版本只写在 README；visualize 的两个 `unused_resource` warning 来自通过 `_set` 帮助函数间接写 Attribute，不影响正确性。
- 本次没有失败项，不需要指出对应的 skill 指引。

rubric_passed/rubric_total: 14/14
