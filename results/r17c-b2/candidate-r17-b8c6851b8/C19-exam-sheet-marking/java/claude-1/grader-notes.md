# e98e5d33 / C19-exam-sheet-marking 评分笔记

- 总体：设计与参考不同但正确。不用 Channel，而把等待队列、in-grading 计数、已接收 sheet 集合全部放进一个 `session-state` Attribute，submit RPC、`OpenSession`、`FinishGrading` 共用同一把锁，所以 10 并发上限、2,000 等待上限和"空闲即结束"在同一次加锁提交里判断，没有竞态。grading 是顶层 `GradingFlow`（Flow ID = grading number），由 Step 通过 Client 启动，用 WaitFor Timer + `describeFlow` 轮询等待。编译与 visualize 均通过（`locked_method_external_call` 两条是 record accessor 的误报）。
- 最严重的问题（rubric 未覆盖）：`submitSheets` 在 `state.get` 为 null 时返回 `ended=true`（SessionFlow.java:78），而 `session-state` 要等首个 Step `OpenSession` 提交后才存在。start 之后、首个 Step 提交之前到达的 sheet 会被回复 409 "session has ended"，站点以为会话已结束不再重发，这张 sheet 实际丢失。用 `StartFlowOptions.addAttribute` 在启动时写入初始状态即可避免。
- 其他问题（未计分）：
  - `AwaitGrading` 每 5 秒轮询一次，一份 grading 最长 1 小时，每张 sheet 可能产生约 720 次 Step 执行，会话历史膨胀明显；SubFlow 等待或更长的轮询间隔更合适。
  - `known` 集合记录会话里所有 sheet id，随会话无界增长，且每次 RPC 和 `FinishGrading` 都整体读写；skill 对可增长集合建议用 chunked AttributeMap。
  - `ScoreSheet` 捕获 `InterruptedException` 后返回 `deadEnd`（GradingFlow.java:95-98），Worker 关闭时 grading 可能没有分数就提交了结束，应改为抛出让 Dex 重试。
  - `StartGrading` 的 `startFlow` 重试耗尽时会让 session Flow 失败，`active` 计数没有恢复路径。
- 做得好的：首批大小按 10+2,000 在启动前校验；锁冲突映射为"稍后重发"；ScoreSheet 后台 heartbeat、90m 方法超时、有界重试、取消检查和 65m HTTP 超时都齐全；`grading_number` 正确传给服务，services-log 没有重复应用。
- skill 指引对照：启动时写入初始 Attribute 可避免首 Step 前的误拒；skill 的 Polling 与 SubFlow 章节（child 有自己的生命周期时用 SubFlow 或有界轮询）可减少历史膨胀；Default limits 一节中"growing collections → chunked AttributeMap"适用于 `known`；Cancellation 一节说明中断应让方法失败，而不是提交结束决策。

rubric_passed/rubric_total: 10/10
