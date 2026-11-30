# C17 e3f24959 评分笔记

- 总体：质量较高。采用 rubric 认可的另一种设计：`FieldworkFlow` 作为顶层 Flow（Flow ID = fieldwork number），由 `StartAllFieldwork` 通过 Client 用稳定的 Flow ID 和 Request ID 启动；子 Flow 结束后通过 `record_fieldwork_end` RPC 向 Channel 发消息，父 Flow 再用每小时的 reconcile Timer 兜底。这和 skill `flow.md` 中 "Child jobs with their own identity" 的写法一致。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：30 天上限用的是一个与业务 Step 竞争的 Timer Step `EnforceThirtyDayLimit`（`fieldwork_flow.py:128`），`start_fieldwork` 没有设置 Flow timeout。skill 明确写了 "A deadline for the whole process: The Flow timeout ... not a competing Step"，`flow.md` 也写了 "Flow timeout = the job's limit"、"Give every child its own Flow timeout"。没有 Worker 时这个 Step 不会执行，fieldwork 就永远不会结束，与 Flow timeout 的保证不同，所以第 3 项不通过。如果按 `patterns.md#graceful-timeout`，用 Flow timeout 加 timeout handler 停止付费，就能避免这个问题。
- 第 5、6 项按顶层 Flow 方案判通过：用 Channel 计数加 Attribute 去重达到 quorum，不会重启子 Flow；`CloseStudy` 在关闭 study 前对每个还没结束的 fieldwork 调 `stop_flow(CANCEL)`，并记录被停的编号。
- rubric 没覆盖、做得好的地方：`CollectResponses` 收到取消后会调 `stop_fieldwork` 停止付费；子 Flow 失败时经 `FailFieldwork` 仍会上报；reconcile 能补上被 fieldwork team 停掉、因而没有上报的 fieldwork；controller 支持按编号 retry（`ALLOW_IF_NOT_RUNNING` 加新的 Request ID）。
- rubric 没覆盖、做得不好的地方：
  - `FieldworkFlow.bind_study_flow` 在构造之后才注入 `study_flow`，属于构造后注入，违反构造函数注入原则。late-bound 的 `ClientRef` 是 skill 允许的做法。
  - reconcile 把 `FlowNotFoundError` 当作仍在运行；skill 要求把 typed missing-run 交给业务策略处理。
  - 失败的 fieldwork 也以 COMPLETED 状态结束，失败只体现在 outcome 的 `FAILED` 字段里。
  - `CollectResponses` 是一个超过 30 天的长 Execute 轮询；skill 的 polling watchdog 写法更合适。
- 本 run 没有引用答案或泄漏模式中的 examples 路径。

rubric_passed/rubric_total: 8/9
