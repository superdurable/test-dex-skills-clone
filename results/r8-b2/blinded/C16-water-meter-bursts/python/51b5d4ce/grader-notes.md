# C16 water meter bursts / 51b5d4ce 评分笔记

- 总体质量高：每个 meter 一个 Flow（`water-meter-<sha256(meter_id)>`），单一 Channel `readings` 只由 `SelectReading` 用 `for_one()` 消费，`RecordConsumption` -> `CheckForLeak` 顺序执行两次服务调用，最后用 `force_complete_if_channels_empty` 加回到 `SelectReading(None)` 的 fallback 原子收尾，compile 和 visualize 都 pass。
- 最严重的 Dex 规则问题：无。RPC `enqueue_reading` 只校验和 publish，不写 Attribute；四个定义都在 persistence schema 里；`READINGS_DONE.get(context)` 在 SDK 1.45.17 对未设置的 int 返回 0（`_invocation_context.py:_default_value`），不会抛错。
- controller 采用 start-first：先用 `DISALLOW` + `request_id=start:{seq}` + `ignore_already_started` 启动，AlreadyStarted 时调 RPC，not running / closing 时切到 `ALLOW_IF_NOT_RUNNING` 再启动。与 rubric 要求的 RPC-first 顺序不同，但按 SDK 文档（request ID 匹配优先于 reuse policy，不匹配仍抛 AlreadyStarted）保证相同：读数不丢、启动竞争重试 RPC、完成后能开新 run、启动读数重发返回原 run，故判 pass。
- rubric 没覆盖的缺点：start-first 让 burst 中每条读数都多一次失败的 start 调用，3 百万 meter 规模下多一倍 admission 往返；Flow ID 用 sha256，运维按 meter ID 直接查 Flow 不直观；`SelectReading` 对非法起始读数抛 `ValueError` 会让 Step 反复重试（controller 先校验，实际触发不到）。
- rubric 没覆盖的优点：RPC 和 start 都带稳定 request ID 并对 UNAVAILABLE/DEADLINE_EXCEEDED 安全重试；controller 对同一 meter 加进程内锁保持提交顺序；`state()` 用 describe-get-describe 保证读数和 run 一致；README 说明了 request 历史有界时依赖消费服务幂等。
- 无失败项，不需要额外 skill 指引；若遵循 skill 的 Root Flow admission 推荐顺序（RPC-first），可省掉 burst 中多余的 start 调用。

8/8
