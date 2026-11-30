# C17 grader notes (run 0e566b80)

- 总体质量高：`FieldworkFlow` 是顶层 Flow，Flow ID 即 fieldwork number；study 在 `StartFieldwork.execute` 中用稳定 Request ID + `ignoreAlreadyStarted` 启动，已启动时按 describe/读 `fieldworkJob`/再 describe 做身份认领，不符记为 rejected；30 天 Flow timeout + HANDLER（上报后 `forceComplete`）；hourly reconcile Timer 覆盖团队 stop 和 timeout；quick study 收敛后用 `stopFlow` 停掉剩余并记录 stopped。全程无锁，RPC 只 publish 到 Channel，Client 调用都在无锁 Execute 中。
- 最严重的问题（边缘场景，不影响评分）：`claimPanel` 认领一个由其他 Request ID 启动、身份匹配但已结束的 run 时，一律记成 `state: "failed"`，不读 outcome，completed 的计数会丢（study-flow.ts:84）。应像 `readEnd` 那样读终态和 outcome。
- rejected admission 的记录 `admission: "rejected"` 是独立状态，计数、停止、报告都按 admission 过滤，功能上正确；但同一条记录的 `state` 字段写成 `"failed"`（study-flow.ts:86），与 skill「its own state, never ended or failed」的措辞不一致，日后改代码时容易被误计入。
- 子 Flow 调 `recordFieldwork` RPC 时没有 `report:<Flow ID>:<run ID>` 形式的稳定 Request ID（fieldwork-flow.ts:71）；靠 study 端按 runId + `running` 状态去重，功能无损，但偏离 flow.md 的 report 规则。
- 全部 rejected（admitted = 0）时，study 要等第一次 1 小时 reconcile Timer 才关闭，不是「at once」；不会卡住，按延迟 nit 处理。
- `StopRemaining` 重试 30 次耗尽后进入 `CloseStudyUnstopped`，在报告里列出 `notStopped` 后关闭；属于可辩护的兜底，子 Flow 仍有 30 天 timeout。
- fieldwork number `FW-<study>-<panel>` 的分隔符有歧义（`A-B`/`C` 与 `A`/`B-C` 冲突），但身份检查比较 `studyNumber` 和 `panelId`，冲突只会变成 rejected，不会错认。
- rubric 未覆盖：上述认领已结束 run 时丢失计数，以及 report RPC 缺少稳定 Request ID；这两点都由 flow.md「Child jobs with their own identity」覆盖（reconcile 第 3 步读终态和 outcome、report 带 `report:<child Flow ID>:<run ID>`），照做即可避免。
- 正面：controller 的 retry 用 `ALLOW_IF_PREVIOUS_FAILED` 和每次重开都不同的 Request ID；Client 通过构造函数注入的 late-bound `Runtime` provider 传入，符合 go.md/patterns.md 的 provider 说法。
- 9/9
