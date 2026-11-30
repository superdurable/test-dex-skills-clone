# 12abd235 grader notes

- 整体质量：好。四个 stage 各自一个 Step，1 小时 retry + `onExecuteFailureProceedTo` 到 `XFailed` 再进 `Reverse`（1 天 retry），reference 由 `flowId/runId/apply|undo/stage` 组成，`status` Attribute 区分四种状态，controller 用 transferId 作 Flow ID 并读 Attribute。compile 和 visualize 都通过。
- 最严重的问题（未扣分）：`Reverse` 先用原 reference 重做失败的 stage（TransferFlow.java:109）再撤销。在提示的“仓库暂时不可用”故障模型下净效果正确，但如果某个 stage 是永久性失败，reversal 会卡在这一步，之前完成的 stage 一个也撤不回，1 天后只能进 `ReverseFailed`；另外目的仓库的库存会短暂出现再消失。
- 小问题：retry 用 `maximumAttempts(1000000)`，Java skill 里写的是“`totalDuration` 管时间，不要用很大的 attempt 数”（java/primitives.md 的 polling 段）；Step 名 `Check`、`Add`、`Remove` 偏短，但还算领域名。
- rubric 没覆盖到的：reference 包含 runId 也算稳定（`IdReusePolicy.DISALLOW`）；start 带 `requestId` + `ignoreAlreadyStarted`，重复 start 能去重，做得好。
- 如果按 skill 的 Recovery Steps 写法（java/error-handling.md 里用 `context.getRecoveryError()` 和 attempt progress 判断不确定的 stage），就不需要先重做再撤销。
- 14/14
