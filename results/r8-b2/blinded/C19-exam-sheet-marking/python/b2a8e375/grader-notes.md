# b2a8e375 / C19-exam-sheet-marking 评分笔记

- 整体质量：较高。没有用 Channel，而是把等待队列（`WAITING`）、在办集合（`ACTIVE`）和计数（`STATUS`）放进同一组 Attribute lock（`sessions.py:90`）。`submit` RPC、`DispatchWaiting` 和 `FinishGrading` 都拿这组锁，所以 2,000 上限、10 个名额和结束判断都没有竞态。结束时在加锁的 commit 里同时确认队列为空、在办为空，并写 `closed`，效果等同 `ForceCompleteIfChannelsEmpty`。
- 判卷是独立的顶层 `SheetGrading` Flow，用稳定的 Flow ID 和 request ID 启动（`sessions.py:179-187`），rubric 明确允许这种做法。
- 最严重的 Dex 规则问题：拿 Attribute 列表当最多 2,000 项的排队队列。每次提交、每次派发都重写整个数组，违背 data-handling.md 的 "Queued intent → Channels"，以及 "ever-growing array rewrites the whole array"。这是效率和规范问题，不影响正确性。
- 次要问题 1：`AwaitGrade`/`RecheckGrade` 用 1 秒 Timer 轮询一份最长 1 小时的判卷（`sessions.py:41-42,196-212`）。每份卷子可能留下约 1,800 轮 Step 历史。patterns.md 说 Timer 形态适合长间隔，短间隔应改用 heartbeat 形态，或改用子 Flow 回报 RPC 加 Channel。
- 次要问题 2：启动子 Flow 时没有设 Flow timeout。flow.md 写的是 "Give every child its own Flow timeout"。
- 次要问题 3：visualize 报了 `lock_requirement_not_declared`（`ADMITTED` 只在 RPC 里读写）。实际上它被其他锁串行化了，没有竞态，但最好声明出来。
- rubric 漏掉的（正面）：`ADMITTED` 加 `FIRST_BATCH` 让工作站重发同一张卷子时保持幂等。RPC lock conflict 有带上限的 backoff 重试。首批卷子在启动时原子写入，比"首个 Step 再发布"更简单。
- rubric 漏掉的（负面）：自行加了不在需求内的 regrade 队列 Flow（`regrades-{number}`），这个 Flow 永不结束（`sessions.py:231`），并且用 1 秒轮询等待 session 结束，增加了复杂度。rubric 只把 regrade 列为 "not scored"，没有约束这类过度设计。
- 照 skill 能避免的问题：按 channel.md/data-handling.md 用 Channel 承载排队意图，按 patterns.md 的 Polling 选择表选择轮询形态，按 flow.md 的 "Child jobs with their own identity" 给子 Flow 设 timeout，或改为回报加 Channel。
- 9/9
