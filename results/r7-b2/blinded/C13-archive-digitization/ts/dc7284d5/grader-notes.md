# C13 dc7284d5 评分笔记

- 总体质量较高：`BeginDigitization` 用 `join.fork` + `goToMany` 同时启动两个分支；每个分支拆成 `Admit*Box` -> 处理 Step -> `Pause*` 三步，每个 Step execution 只处理一个 box；停止由 `requestStop` RPC 写 `stop-requested` Attribute，并通过 Channel 唤醒暂停；`FinishDigitization` 等 `forAllBranches` 再 `gracefulComplete`。compile 和 visualize 都通过。
- 亮点：admission Step 和 stop RPC 共用 `stopped.lock()`，停止边界比 rubric 要求更强；进度 Attribute 按 kind 分开写，不会互相争用；Join 已在 persistence schema 的 channels 中注册。
- 最严重的 Dex 规则问题（item 7）：`recognizeText()`/`correctColor()` 不接收由 Flow ID、kind 和 box 号组成的 reference。外部调用成功但 Dex 没有提交结果时，重试会重新处理这个 box，而服务端没有可用来去重的 key。README 承认需要 idempotency key，但代码里没有传。遵循 dex-app-builder 的 "External effects use an idempotency key from durable identity"（go.md checklist，以及 SKILL.md 中 key 来自 Flow ID 的规则）就能避免。
- item 11：把 5-20 分钟的服务工作建模成 `waitFor` 里的 5 分钟 Timer（`WORK_MS`），box Step 也没有设置 `heartbeatTimeoutMs`、方法超时或 `retryPolicy`。换成真实调用时，会按默认的一分钟 heartbeat 失败并无限重试。按 skills 中长时间 Step 的时间预算指引（覆盖调用时长的 heartbeat/method timeout，加上有上限的 retry total duration 或 maximum attempts）设置即可避免。
- rubric 没覆盖的问题：用 durable Timer 冒充服务处理时长会误导读者，因为真实服务不会在 WaitFor 里"等完再调"。停止发生在 box 处理 Step 的 Timer 期间时，这个 box 仍会等满 5 分钟再处理，符合"做完当前 box"的要求。重复调用 stop 会在 Channel 中留下多余消息，但无害。
- controller 每个命令都会启动一个 Worker，`startFlow` 用 requestId + `ignoreAlreadyStarted` 防止重复启动，stop 会重试 lock 冲突，做得比较周到。

rubric_passed/rubric_total = 9/11
