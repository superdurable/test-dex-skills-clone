# C6-print-order / 4c680e11 评分说明

- 总体质量高：标准的 Await Parallel Steps 设计（Join `fork` + `goToMany` -> `RenderPhoto` 每张照片一个分支 -> `endBranch`；`FinishOrder` 用 `forAllBranches(round)` 等待后构建 summary 并 `gracefulComplete`），与参考答案一致，并额外加了 `ExecuteFailure.proceedTo(RecordRenderFailure)` 失败路径和 `order-state` Attribute。
- 时间预算正确：render 在 Execute 里，method/heartbeat timeout 都是 330s（覆盖 5 分钟调用），retry totalDuration 1h，`context.cancellationSignal` 传给 HTTP 请求，另有 305s client timeout。
- 最严重的 Dex 规则问题：无。
- objective：job.json 里 visualize 为 `error`，原因是 workspace 已无 `node_modules`（`typescript_analyzer_failed`，环境问题）。我在 scratchpad 副本里 `npm ci` 后重跑 `tsc --noEmit` 和 `dexcli visualize --schema-version 2.0`（dexcli v1.48.1），结果 `valid: true` 无诊断；agent 自己生成的 `.local/PhotoPrintOrder.json` 也是 `valid: true`。因此记 visualize pass。
- services log：`applied_more_than_once` 中的 `photo_id: "one"` 重复，是 agent 测试订单里故意放了两个同 ID 的照片条目（history 里 "one" 出现次数是 "faulted" 的 2 倍，两次调用相隔 23ms 并发），不是重试导致的重复 render。
- rubric 未覆盖的优点：按位置 `index` 区分条目，支持重复 photo ID；`FinishOrder` 校验每个 index 恰好一个结果；失败时写入 `failed` 状态和失败照片列表再 `forceFail`；controller 用 `requestId` + `ignoreAlreadyStarted` 做幂等提交，不同内容返回 409。
- rubric 未覆盖的小问题：Flow ID 用 sha256(order_number)，可推导但不便于人工查看；render 服务没有幂等键，worker 中断后可能重复 render（README 已说明并假设重复安全），这属于服务契约限制。
- 失败项：无，无需额外 skill 指导。

11/11
