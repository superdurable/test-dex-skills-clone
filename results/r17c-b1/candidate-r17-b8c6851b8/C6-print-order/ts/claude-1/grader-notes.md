# 6f08fd57 / C6-print-order 评分说明

- 整体质量高：Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，`forAllBranches` 等待全部，`endBranch` 只报告一次结果；1 小时 `executeRetry` 加 `ExecuteFailure.proceedTo(RecordRenderFailure)` 作为失败路径，order 以 `failed` 状态结束而不是永远挂起。
- 时间预算正确：method/heartbeat timeout 6 分钟覆盖 5 分钟的 render 调用，fetch 同时传 `context.cancellationSignal` 和 5.5 分钟的 `AbortSignal.timeout`。服务日志显示 503 后各照片独立重试，`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：每个 Step 类都缺少 `// dex:group` 和 `// dex:explanation` 指令，`dexcli visualize --schema-version 2.0` 报 8 个 blocking diagnostics（`v2_step_group`、`v2_step_explanation`），FDG 2.0 不可用。
- objective visualize：harness 结果为 `error`（workspace 装的是 `typescript` 7.0.2，analyzer 找不到可用的 TypeScript 编译器 API）；我在 scratchpad 副本中用 typescript 5.9.3 重跑，图结构正常抽取，但因上述指令缺失 `valid: false`，记为 fail。
- rubric 没覆盖的问题：controller 在 `StartRendering` 执行前读 `order-status` 会得到 `undefined` 并返回 404 "unknown order"，有一个短暂的误报窗口；未知 order 时 `getAttributes` 可能抛错返回 500。所有非 2xx（包括 400 这种不可重试错误）都会重试一小时。
- rubric 没覆盖的好的地方：start 用 `requestId` + `ignoreAlreadyStarted` 做幂等提交；输入 codec 校验 1-200 张照片和重复 `photoId`。
- 可避免失败的 skill 指引：`dex-app-builder/references/typescript/typescript.md` "Dex Web and the FDG analyzer" 一节要求每个本地 Step 类上方写一行 `dex:group` 和一行 `dex:explanation`；按它做并本地跑一次 `dexcli visualize` 即可发现。选用 TypeScript 7 也让 analyzer 无法运行，跑 visualize 自检会暴露该问题。

rubric_passed/rubric_total: 11/11
