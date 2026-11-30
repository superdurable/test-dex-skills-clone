# 9f86a3aa 评分说明（C8-parking-revenue-sync, Python）

- 整体质量高：一个 agreement 一个长跑 Flow；`WaitForNextExport` 用基于 `flow_started_at` 的锚定 6 小时网格，Timer 触发时 `go_to_many(ExportTakings, WaitForNextExport(n+1))`，慢 export 不会拖动节奏；run-now/skip 都把节奏重置到当前时刻。
- 精确一次：ledger reference 为 `{flow_id}-export-{n}`，Step 重试和运营重试都复用同一 input（flow.py:144,214）。
- 人工恢复：`RetryPolicy(maximum_attempts=3, total_duration=7h)` 显式覆盖 3 次 2 小时尝试；`on_execute_failure_proceed_to(RecordExportFailure)` 记录 `recovery_error.detail`；决策用按 export 号分键的 ChannelMap，RPC 在调用方传入的 `EXPORTS.lock(key)`/`load(key)` 下检查 FAILED 并认领，避免重复决策。
- 结束条件：最后一次 occurrence 进入 `AwaitAllExportsResolved`，等 `RESOLVED.for_n(total)` 后 `graceful_complete`，有 failed export 未决时不会结束。
- 最严重的 Dex 规则问题：无。小问题：run-now/skip 共用一个 `OPERATOR_COMMANDS` Channel（字符串命令，FIFO），与两个 Channel 等价，判通过；`_publish_command` 读 `SCHEDULED_COUNT` 不加锁，可能在最后一次 wait 前多收一条无害的残留命令（属 rubric 不计分的可接受情况）。
- Flow 已关闭时 `get_status` 回落到 `get_attributes`，把 booked/skipped 写成 0（controller.py:70），数据不准确，rubric 未覆盖；本可直接读 EXPORTS AttributeMap。
- `heartbeat_timeout` 设为 2h10m 但 Step 从不发送 heartbeat；因为大于 execute timeout，所以无影响，属多余配置。
- 用墙钟 `_now()` 计算 Timer 剩余时长和导出窗口，符合 skill「读时间来计算调度是可以的，以提交值为准」（dex-app-builder/SKILL.md:265）；reference 未用墙钟，符合 skill 的身份规则。
- rubric 漏掉的点：没检查 Flow 关闭后状态读取是否仍准确；也没检查 skip-next 是否把 takings 窗口并入下一次 export（本方案保留了 `window_from`，做法正确）。
- 未失败项，无需对应 skill 建议。

12/12
