# f20429e7 / C19-exam-sheet-marking 评分笔记

- 总体：设计正确但偏重。没有用 10 个 worker Step 加 `ForceCompleteIfChannelsEmpty`，而是用单线程调度循环（`ReserveSlots` -> `DispatchGrading` -> `CheckGrading`），等待队列放在分批的 AttributeMap 里（`waiting-batches`），全部计数放在一个加锁的 `session-state` Attribute 里。`GradingFlow` 是顶层子 Flow：用稳定 Flow ID 和 Request ID 启动，有身份校验和 3h Flow timeout，通过报告 RPC 写 Channel 并配对账 Timer，符合 `flow.md` 里 "Child jobs with their own identity" 的写法。
- 结束规则等价且原子：admission RPC 和 `ReserveSlots` 共用同一把锁，`ended=true` 和 `gracefulComplete` 在同一次 commit 里完成；RPC 要么先 commit 被纳入，要么看到 ended 返回 ENDED。用 AttributeMap 做 FIFO 也避开了 `maxChannelMessages` 1,000 的默认上限。
- 最严重的 Dex 规则问题：`CheckGrading` 的对账 Timer 只有 5 秒（`MarkingSessionFlow.java:265`）。每一轮都要记两次 Step 执行（`CheckGrading` + `ReserveSlots`），还要对每个 active job 调 `describeFlow`/`getAttributes`。一小时的批改会让会话 Flow 多出约 1,400 次 Step 执行。`patterns.md#polling` 说 Timer 形态的每一轮都会写进 history，应该放大间隔；报告 Channel 已经负责及时唤醒，对账只是兜底。
- 次要问题：`ReportGrade` 调 `invokeRPC` 时没带稳定 Request ID（`flow.md` 要求 `report:<child Flow ID>:<run ID>`）；因为按集合成员去重，所以无害。admission RPC 每次都加载整个 `waiting-batches`（最多 2,000 张），而且突发并发时 RPC 之间会互相锁冲突，只能靠 controller 退避重试（`attribute.md` 要求保持加锁 RPC 简短）。
- 超出需求的范围：自己做了 regrade 和 corrections 调度 Flow（`corrections-<session>`）。这个 Flow 停在 `AwaitCorrection` 永不结束，每个做过 regrade 的会话都会留下一个一直打开的 Flow。rubric 不计分，但增加了复杂度和常驻 Flow。
- rubric 漏掉的点（正面）：首批未就绪前（`head=-1`）提交的 sheet 会被拒绝并重试，不会丢；子 Flow 失败或超时会通过对账计入 `failed` 并释放名额；DispatchGrading 不持锁调用 Client，符合 `attribute.md:48`。
- rubric 漏掉的点（负面）：已预留但还没启动的 sheet 也算进"正在批改"；5 秒轮询导致的 history 增长，以及常驻的 corrections Flow，rubric 都没有覆盖。
- 能避免上述问题的 skill 指引：`patterns.md#polling`（间隔和 history 代价）、`flow.md` 子 Flow 报告的 Request ID 规则、`attribute.md` "Keep locked RPCs short"。

rubric_passed/rubric_total: 9/9
