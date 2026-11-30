# e19412f1 (Python) 评分说明

- 整体质量高：设计和 b020d071 同构，都是顶层 `FieldworkFlow`，ID 为 `<study>-FWnnn`，经 RPC 把结果发到 Channel，study 里有一个循环 Step 收集。`fieldwork_start_options` 是唯一的启动配置，设置 30 天 timeout（`FIELDWORK_LIMIT` 常量）和 HANDLER 策略。
- quick study 达到 `quick_quorum` 后，`StopRemainingFieldworks` 用 `stop_flow(TERMINATE)` 停掉所有还没记录结果的 fieldwork，并记下它们的编号。已经结束但还没上报的会被算成 stopped，rubric 允许这样做。
- start 阶段失败时，`AbortStudy` 会把可能已经启动的 fieldwork 全部停掉，处理得周到。
- 没有发现违反 Dex 规则的地方。`AwaitFieldworks` 等待 `AnyOf(OUTCOME_REPORTS, Timer(1h))`，Timer 触发时用 `describe_flow` 核对没有上报的 fieldwork，例如被 TERMINATE 的。这正是 `core/flow.md:91-95` 规定的子 Flow reconcile 写法，所以 item 5 判通过。
- 另外两点：停止用的是 TERMINATE 而不是 cooperative cancel，模拟里没有付费清理，所以不影响结果。`ClientHolder.set` 属于构造后注入，但 Client 本来就要在 Registry 之后才能建，参考实现也是用 provider。
- demo 只把 `poll_interval` 调成 1 秒，30 天上限没有被缩短。
- 失败项：无。

9/9
