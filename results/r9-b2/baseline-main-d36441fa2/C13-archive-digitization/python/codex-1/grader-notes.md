# C13 grader notes (run 2c96d8d7)

- 总体质量高：两条 lane 各用 admission Step + 处理 Step 两个 Step 类型，box 号来自已提交的 `*_PROGRESS` Attribute，暂停是 WaitFor 里的 durable Timer，stop RPC 与 admission Step 共享 `STOP_REQUESTED` 锁（比 rubric 要求更强的停止边界），结束靠 `LANE_FINISHED.for_n(2)` join 后 `graceful_complete`。
- 编译、`dexcli visualize` 都通过，`.local/evidence.json` 显示做过正常、停止、空 collection 的真实运行。
- 没有发现严重的 Dex 规则违规。
- 小问题 1：`services.py:57-109` 在 async `execute` 调用的协程里用同步 `sqlite3`（timeout=2s），会短暂阻塞 Worker 事件循环，这段 I/O 也收不到 cancellation；只是 fake 服务的代码，不计分。
- 小问题 2：fake 服务的 `active_customer_job` 唯一索引会让一个已经失败的 run 留下的未完成 job 永久挡住同一 customer：之后所有 collection 都会无限循环 `Busy` -> Timer。这不是 Dex 规则问题，但服务端冷却逻辑和 Flow 的 Timer 重复了一层。
- 小问题 3：`Busy` 回退路径会把 Progress 改回 `input - 1` 再交给 admission 重新计算，逻辑正确，但重试次数没有上限，只受 Timer 节奏限制。
- rubric 没覆盖的优点：start 用确定性的 Flow ID 加 `request_id` 和 `ignore_already_started` 保证幂等；stop RPC 在 lock 冲突时有限次重试；按 customer 跨 collection 协调冷却（rubric 允许但不要求）。
- rubric 没覆盖的缺点：admission Step 的 retry 总时长只有 20s，失败会让整个 run 失败；`FINISHED` 和 `active_box` 让状态读取更清楚，但多了一层设计。
- 各项都通过，没有失败项需要对应 skill 指导。
- 11/11
