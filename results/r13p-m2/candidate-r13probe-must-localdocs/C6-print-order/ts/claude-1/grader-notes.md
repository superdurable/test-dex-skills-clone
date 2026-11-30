# C6-print-order / 1b1086bf 评分说明

- 整体质量高：Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，`endBranch` 在调用渲染服务的同一个 Execute 里上报结果，`AwaitRenders` 用 `forAllBranches(round)` 等齐后生成 packing summary 并 `gracefulComplete`，与参考设计一致。
- 渲染调用的时间预算正确：`executeMethodTimeoutMs` 与 `heartbeatTimeoutMs` 都是 6 分钟（覆盖 5 分钟的静默调用），`executeRetry.totalDurationMs` 60 分钟，`fetch` 同时传入 `context.cancellationSignal` 和 5 分钟 `AbortSignal.timeout`。
- 服务日志：P1、P3 各遇一次 503 后只重试本照片，`applied_more_than_once` 为空，佐证了按照片独立重试。
- 客观检查：typecheck 通过；harness 的 `dexcli visualize` 报错。原因是解答把 `typescript` 依赖写成 `^7.0.2`，TypeScript 7 没有 analyzer 需要的 JS API（`Cannot read properties of undefined (reading 'Latest')`）。我在 scratchpad 副本里改用 `typescript@5.9.3` 作为 `--typescript-compiler` 重跑，结果 `valid: true`、无 diagnostics，所以 Flow 本身没有问题，visualize 仍记为 fail。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的地方（好的）：一小时重试用尽后用 `ExecuteFailure.proceedTo(RecordRenderFailure)` 加失败路线，用 `executeLockAttributes` 锁住 `failed-photos` 做读改写，并把状态设为 `needs-attention`；controller 用 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 让重复提交幂等。
- rubric 没覆盖的地方（不足）：失败的分支用 `deadEnd()` 结束而不 `endBranch`，所以 run 永远停在 `AwaitRenders` 等待，没有终态；人工处理的路径（重试或取消订单）没有给出。controller 只读 Attribute，没有 describe run，订单不存在时靠 status 为 undefined 判断。
- 可以避免 visualize 失败的 skill 指引：dex-app-builder `SKILL.md:479` 和 `references/verification-handoff.md:255` 要求交付前对每个 Flow 源文件跑 `dexcli visualize` 并修掉 error diagnostic，照做就会发现 TypeScript 7 的问题；skills 里没有写 analyzer 支持哪个 `typescript` 版本，这是 skills 的缺口。
- 11/11
