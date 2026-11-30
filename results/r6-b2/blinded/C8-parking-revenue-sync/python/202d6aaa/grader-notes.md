# 202d6aaa (C8-parking-revenue-sync, Python) 评分笔记

- 整体质量高：一个长跑 Flow，`AwaitNextTick` 用 `any_of(Channel, Timer 6h)` 加 `go_to_many(BookExport, AwaitNextTick)` 保证节奏不漂移；`BookExport` 3 次重试且 `total_duration` 覆盖三次 2h 尝试，失败进入按导出号 keyed 的 ChannelMap 人工决策；决策 RPC 在调用时 lock+load 该导出的 AttributeMap instance，并在同一 commit 内检查 FAILED 并改成 DECISION_RECEIVED；结束用 `SETTLED_EXPORTS.for_n(total)` 加 `graceful_complete`，不会抢掉待决策分支。compile 和 visualize 通过。
- 未发现严重的 Dex 规则违规。最主要的问题是 SDK 用法：`decide_failed_export` 用 `EXPORT_RECORDS.get(...)` 再判断 `is None`（flow.py:320），`request_*`/`get_agreement_status` 用 `EXPORTS_STARTED.get(context) or 0`（flow.py:281,289,304），但 1.45.17 的 `Attribute.get`/`AttributeMap.get` 缺值时抛 `KeyError`。所以传入未知导出号时 RPC 报错，而不是返回 False；start 之后、`OpenAgreement` 执行之前调用命令也会报错（controller 只预置了 `TOTAL_EXPORTS`，controller.py:45，注释里说的"不竞争第一个 Step"并不成立）。
- rubric 没覆盖的问题：`execute_method_timeout` 正好是 2h，内部 `asyncio.timeout` 是 1h59m（flow.py:174,193），没有给"最长 2 小时"的导出留余量，接近 2h 的导出会被当成失败；Timer 和命令同时就绪时，`has_timer_fired()` 分支会丢掉已被消费的命令（flow.py:137）；visualize 报出 `export-records` 的 `lock_requirement_not_declared` 警告，按当前写入顺序没有实际竞态。
- rubric 没覆盖的优点：skip-next 时"自上次导出以来"的窗口会顺延（window_start 保持不变），重试复用同一个窗口和同一个 reference；`start_flow` 带 request_id 和 ignore_already_started，是幂等的；测试连真实 server，并且不缩短 Timer。
- 能避免上述问题的 skill 指引：按 dex-sdk Python reference 读 Attribute 时要处理 `KeyError`（参考答案的 `read_exports_done` 就是这么做的），或者在 start options 里预置所有 RPC 会读的 Attribute；按 manual-recovery 指引给 execute timeout 在业务上限之上留余量。

rubric_passed/rubric_total = 12/12
