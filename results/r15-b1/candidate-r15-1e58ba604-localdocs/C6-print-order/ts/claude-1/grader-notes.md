# C6-print-order / 1091c6fb 评分说明

- 整体质量高：Join `fork` + `goToMany` 每张照片一个 `RenderPhoto` 分支，`endBranch` 回报结果，`PackOrder` 用 `forAllBranches(round)` 等齐后从 `branchResults` 生成 packing summary 并 `gracefulComplete`；与参考设计一致。
- render 调用在 Execute 中，`executeRetry.totalDurationMs` 1 小时、`executeMethodTimeoutMs` 与 `heartbeatTimeoutMs` 均为 5.5 分钟，覆盖 5 分钟的静默调用，并把 `context.cancellationSignal` 传给 `fetch`。
- 额外做得好：`ExecuteFailure.proceedTo(RecordRenderFailure)` 在重试耗尽后仍结束分支，Join 不会卡住；`PackOrder` 对失败照片 `forceFail` 并把状态设为 `failed`。启动时用 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 防止重复提交。
- services-log：前两次 `render_photo` 返回 503 后按 Step 重试成功，每个 (order_number, photo_id) 只 applied 一次，无多 reference。
- 没有发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：per-call `AbortSignal.timeout(5 min)` 正好等于文档的最大延迟，接近 5 分钟的健康调用可能被中断并重试，建议留一点余量；controller 的 `submit`/`status` 命令每次也启动一个 Worker（`startApplication`），客户端命令没必要启动 Worker；`PackInput` 携带整个 order 而只用到 `orderNumber`（非分支输入，不扣分）。
- 客观结果：typecheck 通过；`dexcli visualize` 在 job.json 中记为 `error`，无 diagnostics、`visualizeFiles` 为空，原因不明（可能是 harness 侧问题），score.json 记为 fail，不影响 rubric。
- rubric 遗漏：未评估失败路径（重试耗尽后的处理）和重复提交的幂等性，本方案两者都处理得好。
- 相关 skill 指引：primitives.md 中关于 `heartbeatTimeoutMs` 需覆盖静默调用的说明已被遵循。

11/11
