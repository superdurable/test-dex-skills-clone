# a0f6149e / C19-exam-sheet-marking 评分笔记

- 总体：单文件 `app.py`，设计正确。单个 `CoordinateSession` 在 `COUNTS` 锁下统一做派发 (+1) 和回收 (-1)，上限 10 成立；`send_sheet` 用同一把锁加 transactional 硬性限制 2,000；结束时用 `force_complete_if_channels_empty`，fallback 回到 coordinator，结束竞态处理正确。grading 是顶层 Flow `Grading`，Flow ID 由 grading number 稳定派生。compile 通过；visualize 失败只是因为一个文件里有两个 Flow（`multiple_flows`），agent 自己用 `--flow` 分别生成了 FDG。
- 最严重的 Dex 规则问题：`GradeInSession`（app.py:92-101）在一次 Execute 里长时间阻塞 `client.wait_for_flow(timeout=90min)`。它没有处理 `LongPollTimeoutError`（import 了但没用），这个错误会消耗 retry；`heartbeat_timeout` 设成 2 小时，Worker 崩溃后要 2 小时才能发现；子 Flow 没设 Flow timeout，违反 skill 的 "Give every child its own Flow timeout"；一张卷子 grading 失败后会重试 4 小时，最后整个 session 失败。按 flow.md「Child jobs with their own identity」，应该让子 Flow 通过父 Flow 的 RPC 回报到 Channel，或者写成 Polling Step（循环、捕获 long-poll 超时、短 heartbeat、有界 retry）。
- 次要问题：`GradeInSession` 返回 `graceful_complete(None)`，正确做法是 `dead_end()`。这会留下一个一直有效的 GracefulComplete 请求，只是因为 coordinator 始终处于活动状态，所以没有出错（step.md 决策表）。waiting 用的是单独的计数器，没用 Channel size，和 patterns.md 的 "Do not keep a separate waiting counter" 不一致；不过它在同一把锁下原子维护，结果仍然正确。
- rubric 没覆盖的地方：好的一面是锁冲突有有界退避，ID reuse 和 Request ID 都按 skill 设置。不好的一面是上面说的子 Flow 等待方式和失败策略（一张失败的卷子会拖垮整个 session），rubric 都没有扣分。
- 遵循 flow.md「Child jobs with their own identity」（子 Flow 回报和 Flow timeout）、patterns.md「Polling」（retry 和 heartbeat 规则）以及 step.md 的 DeadEnd 和 GracefulComplete 表格，就能避免以上问题。
- rubric_passed/rubric_total = 9/9
