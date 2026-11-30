# 793cd00a / C6-print-order 评分说明

- 总体质量高：`DispatchPhotos` 用 Join `fork` + `goToMany` 按照片数分支，`RenderPhoto` 在 Execute 中渲染，重试策略为 1 小时 total duration 加 `ExecuteFailure.proceedTo(ReportRenderFailure)`，`PackOrder` 用 `forAllBranches` 等待全部分支，再从 `branchResults` 生成 packing summary 并 `gracefulComplete`。分支输入有界，Join 已声明在 persistence schema 中，compile 和 visualize 都通过。
- 最严重的 Dex 规则问题（第 10 项失败）：`RenderPhoto.execute`（src/photo-print-order.ts:154-171）以 `context.firstAttemptAt + 1h` 为锚点手写了预算 guard。锚点是 Dex 打的时间戳，但 guard 用 `AbortSignal.timeout(remainingMs)` 打断正在运行的 attempt，并在渲染成功后用 `Date.now() >= deadline` 把成功记成失败。SDK 文档写明 RetryPolicy total duration never ends a running attempt，这里却丢弃了重试预算本来允许的结果，还让结果取决于 Worker 本地时钟。
- 能避免这个问题的 skill 指引：`dex-app-builder/references/core/step.md:156`（"the Step computes no deadline or budget guard of its own"）和 `references/core/patterns.md:458,469`（不要手写与 method timeout 或 retry total duration 重复的 deadline）。
- rubric 没覆盖、但值得一提的好做法：`PackOrder` 校验每个 print line 正好有一个结果；按行号排序后结果稳定；controller 用 `requestId` 加 `IdReusePolicy.DISALLOW` 处理重复提交和内容冲突；Worker 配了 201 个并发槽位，让 200 张照片能真正同时渲染；渲染请求带稳定的 `requestId`，供下游去重。
- rubric 没覆盖的小问题：任一照片失败时整个订单 `forceFail`，没有 packing summary。题目没有定义失败订单该怎么处理，这个选择可以接受，但已渲染照片的结果只在 `orderOutcome` 里体现为 failedPhotos 列表，不在 summary 中。`heartbeatTimeoutMs` 设为 10 分钟，等于 method timeout，对几分钟的静默调用是合理的。
- controller 先读 Attribute、再 `describeFlow`，然后再读一次 Attribute，处理了中间的竞态；Flow 关闭后仍能读到 Attribute，SDK 文档确认 closed run stays readable until purged。

rubric_passed/rubric_total: 10/11
