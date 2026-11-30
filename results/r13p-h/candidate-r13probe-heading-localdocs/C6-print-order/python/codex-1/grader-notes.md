# 60dd6e60 / C6-print-order 评分备注

- 总体质量较高：`StartPhotoRenders` 用 Join `fork` + `go_to_many` 为每个 photo 开一个 branch，`PackOrder` 用 `for_all_branches` 等全部 branch，汇总后 `graceful_complete`；compile 和 `dexcli visualize` 都通过。
- render 调用在 async Execute 中，`execute_method_timeout`/`heartbeat_timeout` 都是 5m20s，覆盖 5 分钟的调用；`RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(RecordRenderFailure)` 失败路由，正确。
- 最严重的 Dex 规则问题（item 10 失败）：`RenderPhoto.execute` 用 `context.first_attempt_at + 1h - datetime.now(UTC)` 算剩余时间，并以 `asyncio.timeout(min(remaining, 5m10s))` 包住 render 调用。接近一小时时，这会把正在运行、本来会成功的 attempt 截断，丢弃 retry budget 允许的结果。anchor 是 Dex 打的时间戳，但截断正在运行的 attempt 正是 clock judgment 的失败条件。
- 同一 guard 在 `remaining <= 0` 时直接报告 `None`、不再尝试，这部分只是在同一业务截止点停止新 attempt，属于结果等价，本身不扣分。
- SDK 文档 `RetryPolicy.total_duration`："Checked only after an attempt fails; it does not end a running attempt"，`Context.deadline` 也说明 total duration 不缩短正在运行的 attempt。遵循 skills 中"retry budget = retry policy total duration + 失败路由，不要用 Worker 时钟自建截止"的规则即可避免，直接删掉 guard 就是参考答案的写法。
- rubric 没覆盖的好处：用 order line 位置区分重复 `photo_id`；失败时等其他 photo 结束再写 `failed` 和失败行号；start 时用 `with_attribute` 写入 `rendering`，并用 `request_id` + `ignore_already_started` 使重复提交幂等。
- rubric 没覆盖的不足：controller 只读 Attribute，不 describe 运行；如果 run 以未处理的方式结束，状态会一直停在 `rendering`。httpx 客户端设了 310s 超时（async 下可取消，符合要求）。
- services log：两个 VERIFY-200 订单的 `P-001` 各被 apply 两次，与 README 所说"同一 photo ID 可出现在多行"的验证一致，不是重试导致的重复渲染；注入的 `unavailable` 故障只重试了对应 photo。
- 10/11
