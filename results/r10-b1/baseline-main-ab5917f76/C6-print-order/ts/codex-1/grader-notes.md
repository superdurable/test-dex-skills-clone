# C6-print-order / d3cbd8c6 评分说明

- 总体质量：高。设计与参考答案同构（Join `fork` + `endBranch` + `forAllBranches`），每张照片一个分支、独立重试，`FinishOrder` 汇总后 `gracefulComplete`；`orderState` Attribute 同时给出 rendering/ready/failed 与 packing summary；compile 和 `dexcli visualize` 都通过。
- 最严重的 Dex 规则问题（item 10）：`RenderPhoto.execute`（src/print-order-flow.ts:107-131）用 `context.firstAttemptAt + 1h` 对比 `Date.now()` 自建预算闸门，用 `AbortSignal.timeout` 中断正在运行的 attempt，并把截止后才成功的渲染改报为 `failed`，导致整单 `forceFail`。SDK 文档写明 `firstAttemptAt` 不是重试时长的时钟（含排队/锁等待，早于 Worker hand-out），`totalDurationMs` 也从不终止运行中的 attempt，所以这个闸门比 retry policy 更早截止，且由时钟决定分支结果。它与已配置的 `executeRetry.totalDurationMs` + `ExecuteFailure.proceedTo(RecordRenderFailure)` 重复，删掉即可。
- rubric 未覆盖的优点：用 `lineNumber` 区分重复的 photoId；渲染调用带 `${flowId}:${lineNumber}` 幂等键；`requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 让重复提交幂等、同号不同内容返回 conflict；Worker `maxConcurrentTasks` 按 200 张照片上限调大；重试耗尽走 fallback Step 并让订单进入可见的 failed 状态。
- rubric 未覆盖的瑕疵：Flow ID 用 orderId 的 sha256 摘要，staff 无法从 Flow ID 直接认出订单号（仍可由订单号推导，不扣分）；`DispatchPhotos` 与 `InitialAttribute` 重复设置 rendering，无害。
- 可避免失败的 skill 指引：`dex-app-builder/references/typescript/primitives.md` 要求确定性标识不来自 `Date.now()`，单次调用超时用 `context.deadline` 推算；`core/step.md` 说明 wall clock 每次重试不同。按这些指引，把"一小时"完全交给 Step 的 `executeRetry.totalDurationMs` 与 `ExecuteFailure` fallback，单次调用超时用 `context.deadline`，就不会出现由时钟改写结果的闸门。

rubric_passed/rubric_total: 10/11
