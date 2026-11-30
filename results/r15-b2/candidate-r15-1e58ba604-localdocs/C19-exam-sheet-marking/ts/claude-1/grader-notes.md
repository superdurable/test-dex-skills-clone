# C19 / 0b75bd66 评分说明

- 整体质量高：会话 Flow（Flow ID = session number）+ 10 个 `GradeNext` 槽位 + 单个 `counts` Attribute 锁串行化接收、开始评分、结束判断；两个 1,000 条 Channel 承载 2,000 等待上限；controller 处理锁冲突、"opening"、会话结束三种拒绝。评分 Flow 是顶层 Flow，由 `StartGrading` 用稳定 Flow ID（grading number）经 Client 启动，属于 rubric 允许的替代设计。
- 结束规则没有用 `ForceCompleteIfChannelsEmpty`，而是把 waiting 计数放进同一把锁下的 Attribute，RPC 与所有 Step 共用该锁，`RecordResult` 在 waiting==0 && grading==0 时 `forceComplete`（session.ts:246）。按同等保证判为通过：被 WaitFor 取走但尚未 Execute 的 sheet 仍计在 waiting 里，不会丢失。但正确性依赖每个 publish 都同步加计数这一不变量，比 Dex 原生的原子条件更脆弱。
- 空首批：controller 不拒绝空批，`OpenSession` 会直接 `forceComplete`（session.ts:90-93）；因为 RPC 在 phase="opening" 时一律拒收，不会丢 sheet，所以判为通过。不过站点会先收到"稍后再发"，重发时才收到"已结束"。
- 最主要的 Dex 规则问题：`AwaitGrading`（session.ts:183-215）在 Execute 里每 30 秒用 `waitForFlow` 长轮询一次并 self-`goTo`。一个 1 小时的评分会在会话 history 里产生约 120 次 Step 执行。skill 的 Flow 边界规则说，频繁轮询的跨 Flow 交互会排除这种拆分；SubFlow 等待（参考答案）可以免去这些执行，也不需要 `getClient` 这种构造后注入的闭包（registry.ts:21-25）。rubric 没有对此扣分。
- 超时预算做得好：`ScoreSheet` 的 heartbeat 和 method timeout 都设为 70 分钟，fetch 同时带 `cancellationSignal` 和 65 分钟 `AbortSignal.timeout`，4xx 永久拒绝用 `forceFail` 决策，没有走重试。
- rubric 没覆盖的方面：`sheets` AttributeMap 每个 sheet 存一条记录（含 duplicate 检测），会随会话增长；评分 Flow 用了 `IdReusePolicy.DISALLOW`，markers 按 grading number 重评时需要另行处理（rubric 不计分）。服务日志共 36 次调用，全部 ok，没有重复 apply。
- 客观检查：compile 通过；visualize 的 harness 结果为 "error"（没有分析到任何文件），可能与依赖里的 `typescript@^7.0.2` 有关，score.json 记为 fail。
- 对应的 skill 指引：Flow 边界的第四个问题（频繁 RPC 或轮询时不要拆分）和 short-lived parent / SubFlow 模式，按它们做可以避免轮询开销；用 `ForceCompleteIfChannelsEmpty` 可以免去手工维护 waiting 计数这一不变量。

rubric_passed/rubric_total: 10/10
