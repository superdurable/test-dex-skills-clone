# C19 98d191ff 评分笔记

- 整体质量较高：选了 rubric 允许的方案，把评分做成顶层 `GradingFlow`（Flow ID 是 grading number），由 `StartGrading` 通过 Client 启动，再用 `report_grade` RPC 发到 `DONE` ChannelMap，加 5 分钟 reconcile Timer，持久地等结果。`SessionFlow` 有 10 个 `HandleRequest` 槽位；在 `COUNTS` 锁下维护进行中计数，计数归零时用 `force_complete_if_channels_empty` 加 fallback 结束 session，这部分和参考答案的保证一致。
- 等待队列拆成两个 1000 容量的 Channel（`QUEUES`）。`send_sheets` 在 `COUNTS` 锁下按记录的 q0/q1 判断是否已满。计数是在 Execute 里扣减的，所以总是大于等于真实队列长度，2,000 的上限守得住，不会超收。
- 最严重的 Dex 规则问题（不影响 rubric）：子 Flow 可以按 grading number 重新打开（`regrade` 用 `ALLOW_IF_NOT_RUNNING`），但父 Flow 没有记录或认领 run ID。report 不带 run ID，也没有稳定的 Request ID（`grading_flow.py:72`）。`AwaitGrade` 的 reconcile 用 Flow ID 读最新 run 的状态和 `GRADE`，前后都没确认 run ID（`session_flow.py:137-142`）。skill `flow.md` 的 "Child jobs with their own identity" 要求子 Flow 可重开时，父 Flow 按 run ID 绑定并校验。
- 其次是 `Runtime` 先构造、后填 client 和 flow 字段（`runtime.py`、`app.py:24-36`），属于构造后再接线。skill 写的是 "Client injected through the Flow constructor"。
- `FlowAlreadyStartedError` 分支直接记为 failed 并计数，没有按 skill 读已有 run 核对业务身份。不过 SEEN 去重保证同一 session 内每个 sheet 只启动一次，实际只有 regrade 会和它冲突，风险低。
- visualize 给出的 `locked_method_external_call` 是误报：`QUEUES[0].results`、`grading_number`、`SessionSummary` 都不是外部调用，锁内没有慢操作。
- rubric 没覆盖到的优点：重复 sheet 去重（`SEEN` AttributeMap）、评分失败走 recovery Step 后仍上报并释放槽位、子 Flow 设了 Flow timeout，父 Flow 的 reconcile 能兜住子 Flow 超时。
- rubric 没覆盖到的缺点：lock conflict 重试 8 次后直接抛异常，没有回复站点"稍后再发"；第 7 项的 waiting 数用计数器而不是 Channel size，会把已被取走、还没进 Execute 的 sheet 算成 waiting，有短暂误差（我判为等价通过）。
- 如果按 skill `flow.md` 关于可重开子 Flow 的 run ID 规则，以及 report Request ID 用 `report:<child Flow ID>:<run ID>` 来做，上面第一条问题就能避免。

9/9
