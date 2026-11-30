# C19 run 29d5ef12 评分笔记

- 总体：业务行为全部满足，compile 和 visualize 均通过。设计偏复杂：grading 是顶层 Flow `GradingJob`（rubric 允许的替代方案），session 用单条顺序 Step 链（`DispatchSheets` -> `StartGradingJobs` -> `ReconcileGrades`）代替 10 个并行 worker，用 `PROGRESS.active` 记录槽位，结束时用 `force_complete_if_channels_empty` 同时检查两个 Channel，并带 fallback。
- 最严重的问题（不是硬性规则违反）：父 Flow 通过 1 秒 Timer 循环调用 `describe_flow` 轮询每个 grading 的终态（marking.py:120,128,200-225）。一次 grading 最长 1 小时，所以每个 session 每小时最多写入约 7200 次 Step 执行。skill 允许“父 Flow 轮询子 Flow 终态”，但也说明这种做法更重，并建议“Wait with Attribute match, not polling”。让子 Flow 通过 RPC 回报，或改用 SubFlow，可以大幅减少 history。
- 等待计数用 `WAITING` Attribute，不读 Channel size。为了避开每个 Channel 1000 条 pending 的限制，inbox 拆成两个 Channel，按 1000 一块轮换（marking.py:61-63）。逻辑正确，但增加了理解和维护成本。
- dexcli 的 warning：两条 `locked_method_external_call` 是误报（读 Channel results、构造 dataclass）。两条 `lock_requirement_not_declared` 没有实际竞争：`READY` 打开之前 RPC 不写，写 `waiting` 的地方都持有同一把锁。不过没有声明 `writes_require_lock`。
- rubric 漏掉的点（偏好的方面）：方案用 ADMITTED map 对 sheet 去重，用 request_id 让重复启动保持幂等；自带的 verify.py 覆盖了“结束瞬间提交”的竞争、2000 上限和 session_ended。
- rubric 漏掉的点（不好的方面）：grading 启动遇到 FlowAlreadyStartedError 时只计入 `failed`，不会重试这张 sheet；regrade 复用 `MarkingSession` 类型，以 `review-{session}` 作为 Flow ID，模型不直观（不计分项）。
- 第 5 项没有按 rubric 的写法“在同一把锁下 +1/-1”：计数器只由单条串行 Step 链写，RPC 不写它，所以不存在竞争，按等价保证判为通过。
- 第 9 项中，RPC 写了 `WAITING` 和 `ADMITTED`，属于准入记账，没有外部调用，判为通过。
- 如果遵循 skill 的 Polling 指引（用更长间隔的 WaitFor Timer，或用长时间运行的 Execute 加 heartbeat），或遵循 child jobs 指引里“子 Flow 通过 RPC 回报”的做法，可以避免高频轮询。

rubric_passed/rubric_total: 9/9
