# a47df3ce / C19-exam-sheet-marking 评分笔记

- 总体：质量较高。设计与参考不同：单个 `DispatchGrades` 调度 Step 持有 `session-progress` 锁，从两个 waiting Channel 按序号取件，最多保留 10 个 reservation；每张卷子由 `StartGrading` 通过 Client 启动顶层 `SheetGradingFlow`（稳定 Flow ID = grading number），`CheckGrading` 用 Timer 持久轮询 `describeFlow`。rubric 明确接受顶层 grading Flow 的设计。
- 结束规则：没有用 `forceCompleteIfChannelsEmpty`，而是在 RPC 也要的同一把锁下检查计数器 `waiting===0 && active===0`，并在同一 commit 写 `status: "ended"` 后 `forceComplete`（src/session-flow.ts:133-135）。因为 RPC 拿不到锁就不能 publish，锁内计数器准确，等价于原子关闭，判通过。
- 2,000 上限用锁内计数器而不是 Channel size，同样是严格上界（skills 所说的 "locked reservation"）；计数也由该计数器给出。
- 最严重的问题（rubric 未覆盖）：`CheckGrading` 每秒轮询一次另一个 Flow（默认 `GRADING_POLL_SECONDS=1`），一份 1 小时的评分会产生约 3600 次 Step 执行和跨 Flow 调用，撑大 session 的 history 和成本。skills 的 Flow-boundary 规则警告过高频的跨 Flow 轮询；改用 SubFlow 等待（参考做法）或更长的轮询间隔即可避免。
- 范围扩张：额外实现了重评分和 session 结束后永不结束的 `regrade-queue-<n>` Flow（src/session-flow.ts:133 只在 mode=session 时关闭），以及两条 Channel 分片、receipt AttributeMap 去重；不计分，但增加了复杂度。
- visualize 的两个 `locked_method_external_call` 警告指向纯函数 `gradingNumber`/`receiptKey`，是误报，锁内没有真实外部调用。
- rubric 漏掉的点：没有检查"等待其他 Flow 完成的方式成本"（轮询频率）；也没有检查 StartGrading 永久失败时 slot 是否会泄漏（这里依赖默认重试，可接受）。
- 9/9
