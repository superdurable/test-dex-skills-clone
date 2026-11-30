# 1c6bb58a / C13-archive-digitization 评分说明

- 总体质量高：`StartDigitization` 用 `goToMany` 同时启动 `RecognizeBox` 和 `CorrectBox` 两个自循环 Step，每次 Execute 只处理一个 box，box 号放在 Step input 里。
- 暂停：从第 2 个 box 起，WaitFor 是 1 分钟的 durable `Timer`，和本 kind 的 `stop-signals` ChannelMap 信号用 `Wait.anyOf` 组合。stop 期间可提前结束暂停，属于 rubric 允许的 alternative。
- stop：RPC 写 `stop-requested` Attribute，并给每个 kind 发一条信号。Execute 在调用服务之前检查标志，然后 `gracefulComplete`，正在处理的 box 不会被取消。两个分支都用 `gracefulComplete` 结束，没有 `forceComplete`。
- 幂等：reference 是 `${flowId}:<kind>:<box>`，done 计数和 box 的 decision 一起提交。`IdReusePolicy.DISALLOW` 加上 `ignoreAlreadyStarted` 让重复 start 安全。
- 时间预算正确：`heartbeatTimeoutMs` = `executeMethodTimeoutMs` = 40 分钟，大于 20 分钟。重试次数和总时长都有上限，`context.cancellationSignal` 也传给了服务。`ExecuteFailure.proceedTo` 把重试耗尽的情况路由到失败 Step，并记录 `failed` 状态。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的优点：控制器 stop 时吞掉 `FlowNotActiveOrNotFoundError`；附带集成测试（`test/digitization.test.ts`），覆盖 stop 时卡在某个 box 的场景。
- rubric 没覆盖的小问题：fake 服务忽略 `signal` 和 `idempotencyKey`，但 rubric 允许返回固定结果的 fake。start 的 `requestId` 含 boxCount，同一 collection 换 boxCount 重试时依赖 `ignoreAlreadyStarted` 和 `DISALLOW` 兜底，不影响正确性。
- stop 检查发生在 Execute 开始时，属于 rubric 第 5 项接受的边界：已交给 Worker 的那个 box 可能还会跑完。
- 没有失败项，所以不需要额外的 skill 指引。主要靠遵循了 typescript primitives.md 里 heartbeat/executeRetry 和 Channel 的规则。
- 11/11
