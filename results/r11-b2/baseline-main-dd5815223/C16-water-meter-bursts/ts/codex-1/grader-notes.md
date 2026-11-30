# 86d1aa2c / C16-water-meter-bursts 评分说明

- 总体质量高：每个 meter 一个 Flow ID（`meterFlowId` 对 meterId 做 hash），start 输入由起始 Step 处理，后续读数进入唯一的 `readings` Channel，由 `TakeNextReading` 用 `forOne` 单独消费；`CheckForLeaks` 用 `forceCompleteIfChannelsEmpty` 收尾，fallback 回到消费 Step，没有残留运行。
- 两个服务调用分在两个顺序 Step 的 execute 里（rubric 认可的替代写法），consumption 传 `{meterId, sequenceNumber}` 作为 reference。
- 控制器采用 start-first：`ALLOW_IF_NOT_RUNNING` + `requestId: start:<seq>` + `ignoreAlreadyStarted`，AlreadyStarted 时调 RPC，RPC 报 not-active/closing 时重试 start，有上限并返回 503，不吞错误。与 rubric 字面的 RPC-first 不同，但与 skills 中 Go external-publishing drain 模式描述一致，保证相同，判通过。
- 最严重的 Dex 规则问题（未计分）：`MeterController.pendingAdmissions` 用进程内 promise 链按 meter 串行化 admission，属于 skills Root Flow admission 规则明确禁止的"用 lock 串行化 start"；它对正确性不是必需的，多实例部署时也不提供保证，属于多余机制。
- 次要：计数 Attribute 用 `doubleCodec`（整数计数用 double 不够贴切）；start 的 Request ID 只含 sequenceNumber，依赖 Request ID 按 Flow ID 作用域，可接受。
- rubric 没覆盖的：进程内串行化 admission 这类多余的 serialize 机制；HTTP 层校验、503 语义、README 写得清楚是加分项。
- 若遵循 skills `patterns.md#root-flow-admission`（"Never add a ... lock ... to deduplicate or serialize starts"），可避免 pendingAdmissions。
- 8/8
