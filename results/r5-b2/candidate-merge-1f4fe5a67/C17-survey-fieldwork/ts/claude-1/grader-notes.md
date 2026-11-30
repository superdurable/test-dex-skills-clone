# 8d98d273 (TypeScript) 评分说明

- 整体质量高：采用顶层 Flow 方案。`FieldworkFlow` 包含 polling Step、停止付费 Step、只记第一个结果的 Step（带锁）和上报 Step，另有一个带锁的 `stopFieldwork` RPC，能处理"还没 open 就收到 stop"的竞态。study 经 RPC 和 Channel 收集结果，存进 AttributeMap 去重，并按 `core/flow.md:91` 用 `AnyOf(reports, Timer(reconcile))` 做 reconcile。
- 最严重的问题（item 3 失败）：`startFieldwork` 没有设置 Flow timeout。30 天上限是一个和 polling 并行的 Step `FieldworkDeadline`，它的 Timer 要等 `OpenFieldwork` 提交后才会注册。skill 明确要求子 Flow 的期限用 Flow timeout，由 server 强制执行，不受 Step 状态影响。
- quick study 达到 `ceil(n/2)` 后，`StopRunningFieldwork` 逐个调 fieldwork 的 `stopFieldwork` RPC。被接受的记为 stopped；已经自己结束的读出结果，记为 ended。
- rubric 没覆盖到的地方：停止和超时两条路径都会主动停止付费，再上报给 study，做得不错。测试和 demo 只调短了 `pollIntervalMs`，没有动 30 天上限。
- 失败原因归类：
  - item 3 `agent-slip`：`dex-app-builder/references/core/flow.md:88`（`Flow timeout = the job's limit`）、`flow.md:112`（"Give every child its own Flow timeout"）和 `core/timer.md:13`（"A deadline for the whole Flow: The Flow timeout and timeout handler, not a competing Step"）都写得很清楚。
  - 次要的 `skill-gap`：`core/step.md:154` 写着 "A business deadline for the Flow uses a durable Timer, as in the Polling watchdog"，和上面几条冲突，可能误导了 agent。

8/9
