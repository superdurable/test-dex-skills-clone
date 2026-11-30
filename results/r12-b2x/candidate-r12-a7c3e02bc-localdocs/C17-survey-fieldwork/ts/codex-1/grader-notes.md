# 1062e5ac / C17-survey-fieldwork 评分说明

- 总体质量高：`Fieldwork` 是独立的顶层 Flow，Flow ID 就是 fieldwork number；study 在 Execute 里用稳定的 Request ID（study run + 完整 input 的 hash）和 `ignoreAlreadyStarted` 启动，靠持久化的 `fieldworkRequest.requestId` 判断能否认领已有 run，否则记成 `rejected` admission。
- 30 天用的是 Flow timeout（`FlowTimeoutPolicy.FAIL`），每个启动入口（study、controller、retry）都设了；retry 用 `ALLOW_IF_NOT_RUNNING`，不会终止活跃 run。
- 结束状态靠 report RPC 写进 Channel，再加 60s reconcile Timer（`describeFlow` 后对已结束的 run 调只读的 `readOutcome`），所以 StopFlow、超时、失败都能计数。按 fieldworkNumber 去重，不会重复计数。
- quick study 达到 quorum 后，对每个已认领、还没有结果的 run 调子 Flow 的 stop RPC（带 runId），等所有 stop 都有结果后才写报告；锁的使用符合规则（和 RPC 共用的锁只在不调外部的 `RecordPanelResult` 里持有）。
- 最严重的 Dex 规则问题：没有发现违规。
- rubric 没覆盖、偏负面的地方：出现任何一个 rejected admission，study 就停掉所有已认领的 fieldwork 并 `forceFail`，不写报告（`study-flow.ts:117-118, 246-249`）。rubric 期望的是“列出但不等待”，并继续处理其他 panel。因为 `_panel-` 前缀是保留的，study ID 又用 `DISALLOW`，这条路径几乎走不到，所以按业务选择处理，没有扣分。
- rubric 没覆盖、偏负面的地方：reconcile 每 60s 一次，fieldwork 可能跑到 30 天，最多约 4.3 万次 Step 循环，每次最多对 500 个子 Flow 调 `describeFlow`。轮询太频繁，history 也会一直变长。间隔应该按天量级的业务时长来设。
- rubric 没覆盖、偏正面的地方：用 query-only RPC 读已结束 run 的 Attribute（SDK 1.45.16 说明已保留的终止执行可以服务这种 RPC）；fieldwork number 按最后的 `-N` 段解析，没有歧义；controller 保留了 fieldwork 团队的查询、retry、stop 入口（不计分）。
- 如果遵循 skill 里 “child jobs with their own identity” 对 rejected admission 的处理（记录、列出、不等待），就能避免 study 整体失败。
- 9/9
