# C18 评分笔记（run 5f5dc7bd）

- 总体：设计与参考不同但正确。account Flow 是一个带锁的持久 semaphore（`intake` Attribute 里的 FIFO `waiting` 和 `running` 列表，`offer`/`release`/`closeIntake` 三个 RPC 共用一把锁）；每个文档一个 `DocumentSubmissionFlow` 拥有文档并持有 slot；翻译是 top-level `TranslationFlow`，Flow ID 来自提交号。compile 和 visualize 通过，只有 warning。
- 25 并发上限、500 等待上限、关闭后不再授予新 slot、剩余 slot 跑完后 drain、再次提交时重开，都是在锁内原子完成的；关闭时清掉的等待文档仍由各自的 submission Flow 持有，会自动重新提交，不会丢。
- 最严重的 Dex 规则问题：Flow 之间靠 Timer 轮询协调。每个排队中的 submission 每 10s 用 `getAttributes` 读一次 account（`src/submission.ts:122-135`），每个翻译中的 submission 每 2s 调一次 `describeFlow`（`src/submission.ts:202-216`）。4 个 account 各 500 个排队时，大约每秒 200 次跨 Flow 读；release 后交出的 slot 最多空闲约 12s。SKILL.md 的 "Flow boundaries"（不要在频繁事件或轮询上跨 Flow 通信）和 "Wait with Attribute match, not polling" 都不鼓励这种做法。参考设计里，worker Step 用 `ForOne` 立刻取下一个文档，没有这个问题。
- 次要问题：`intake` 是一个会长到约 525 个 ID 的单个 Attribute，每次 offer 和 release 都整体重写（patterns.md：单个会增长的 Attribute 应拆成有界的 AttributeMap，或者用 Channel 存等待列表）。如果 submission Flow 被外部 `StopFlow`，它在 `running` 或 `waiting` 里的条目没有人清理，slot 会泄漏。
- rubric 没覆盖到的好的方面：`offer` 按提交号幂等，可以安全重放；`release` 绑定了 account run ID；翻译的 stop 和 retry 都有 run 级别的身份校验，vendor 调用也有取消路径。
- rubric 没覆盖到的问题：上面说的轮询延迟和读流量，rubric 第 2 条只看上限和 slot 是否被占用，不扣这一项；用 Attribute 列表代替 Channel size，在锁内是正确的，所以按等价机制判通过。
- 避免上述问题可遵循的 skill 指导：patterns.md 的 Parallel SubFlows / back-pressure 写法（固定 worker 池加 `ForOne` 取 Channel 消息，RPC 只检查 Channel size）；patterns.md 第 996 行关于单个会增长的 Attribute 的规则；flow.md 中让子 Flow 通过父 Flow 的 RPC 回报结果、发布到 Channel 的写法，用来代替高频 `describeFlow` 轮询。
- rubric_passed/rubric_total = 9/9
