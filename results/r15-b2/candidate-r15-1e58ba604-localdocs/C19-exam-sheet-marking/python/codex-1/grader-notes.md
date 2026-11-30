# C19 b0ff4885 评分说明

- 总体：设计正确但比参考答案复杂得多。用锁住的 `SESSION` Attribute 加 AttributeMap `waiting-sheets` 做 FIFO 队列（不用 Channel），按需调度 `Dispatch` 分配 10 个槽位；每次 grading 是 Client 启动的 top-level `SheetGrading` Flow，Flow ID 稳定。admission、dispatch、收尾都用同一把 `SESSION` 锁，所以 `FinishGrading` 中的 "waiting==0 且 being_graded==0 → force_complete" 是原子的，等价于 `ForceCompleteIfChannelsEmpty`。compile 和 visualize 都通过，services 日志里没有重复 apply。
- 最严重的 Dex 规则问题：`TrackGrading` 每轮在 Execute 里做 8 秒的 `wait_for_flow` 长轮询，然后立即 `go_to` 自己（session.py:181-188），中间没有 WaitFor Timer。一次一小时的 grading 大约要 450 次 Step 执行，10 个槽位一起跑时，session Flow 的 history 增长很快。skill 的 "Poll from Execute"（WaitFor Timer 循环）和 top-level child 模式（child 用 RPC 回报，parent 再按 reconcile Timer 读 run 状态）都能避免这个问题。不影响评分项。
- rubric 没覆盖的问题：regrade 用的 `marking-regrades-*` Flow 复用 `MarkingSession`，且 `regrades_only=True`，`FinishGrading` 永远不会关闭它（session.py:231），这个 Flow 会一直运行。
- rubric 没覆盖的问题：`ScoreSheet` 设了 `maximum_attempts=1`，任何失败（包括发出请求前的连接失败）都会进入 `SettleUncertainScore`，占着槽位 1 小时，然后记为 failed 并等 marker 手动 regrade。这样做保守地守住了 license 上限，但没有自动重试。prompt 对此没有要求，属于业务取舍。
- 做得好的地方：首批 sheet 作为 initial Attributes 在 start 时原子写入，所以第一个 Step 之前送来的 sheet 不会丢；首批为空或超过 2,000 张时在 start 前拒绝；锁冲突时 controller 退避重试，最后报 busy，提示 station 稍后再发；有锁的 Step 里不做外部调用（遵守 "Keep external calls out of Step methods that hold a lock an RPC takes"）；scoring 调用的 heartbeat 和 method timeout 都是 1h2m，并有 `asyncio.timeout`，能响应 async cancellation。
- visualize 对 `regrade-requests` 报了 `lock_requirement_not_declared` warning。实际上所有写入都在持有 `SESSION` 锁的 RPC 里，不会并发写，是误报；可以给定义加上 `writes_require_lock` 来消除。
- 复杂度：regrade 分派 Flow、hash 后的 ID、revision 去重让代码远超题目所需。skill 的 "Parallel Steps before SubFlows" 和简单 worker pool 模式（10 个 `ForOne` worker）可以大幅简化。
- 10/10
