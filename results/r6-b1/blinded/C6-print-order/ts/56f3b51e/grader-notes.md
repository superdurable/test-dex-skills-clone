# C6-print-order / 56f3b51e 评分笔记

- 整体质量高：采用 Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `forAllBranches` 等待全部分支，`branchResults` 组装 `PackingSummary` 后 `gracefulComplete`，设计与参考答案基本一致；compile 和 `dexcli visualize` 均通过，无 diagnostics。
- 最严重的 Dex 规则问题：无。分支输入有界（只含 `position`、一张照片、`orderId`、`round`），Join 已声明在 persistence schema，Flow 内无时钟或随机数。
- 重试设置：`executeRetry.totalDurationMs` 1 小时，另设 `maximumAttempts: 20`；按 5s 起步翻倍、上限 5min 的退避，20 次的间隔总和约 70 分钟，因此由 1 小时上限生效，不会提前停止。10 分钟 method 与 heartbeat timeout 适合几分钟的渲染。
- rubric 未覆盖的优点：重试耗尽后用 `ExecuteFailure.proceedTo(RecordRenderFailure)` 仍对该分支 `endBranch` 一次，避免 Join 永远等不到；`idempotencyKey` 按 `flowId` + `position` 生成，提示真实服务去重；`requestId` + `ignoreAlreadyStarted` 让重复提交幂等；用 `position` 区分可能重复的 photo ID。
- rubric 未覆盖的偏差（不扣分）：重试耗尽时订单以 status `failed` 加上含失败项的 summary 完成，这是需求之外的补充语义，但与"全部渲染完才 ready"不冲突。
- controller 通过 Attribute 读取状态和 summary，并用 `waitForFlow` 等待完成，没有使用 describe；rubric 允许 Attribute 方式。
- 未发现需要用 skill 指导来避免的失败项。

11/11
