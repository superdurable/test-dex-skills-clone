# C6-print-order / 54dd94aa 评分笔记

- 整体质量高：按 Await Parallel Steps 模式实现，`StartRendering` 用 Join `fork` + `goToMany` 按照片扇出，`RenderPhoto` 在 Execute 里调用真实的 provided render service，`FinishOrder` 用 `forAllBranches` 等全部分支后从 `branchResults` 组装 packing summary 并 `gracefulComplete`。
- 时间预算正确：method 和 heartbeat timeout 都是 315s（> 5 分钟），`executeRetry.totalDurationMs` 为 1 小时，`ExecuteFailure.proceedTo(RecordRenderFailure)` 把耗尽的分支以 failed 报告结束，不会卡住其他照片；`context.cancellationSignal` 和 305s 的 `AbortSignal.timeout` 一起传给 `fetch`。
- 最严重的 Dex 规则问题：无。
- 小问题（不计分）：315s 的 method timeout 只比服务承诺的 5 分钟多 15s 余量，网络抖动时可能误判超时并重试；heartbeat timeout 与 method timeout 相同，等于不用心跳，可以接受但余量偏小。
- Flow ID 是 `print-order-<sha256(order_number)>`，是确定性派生，满足 item 7，但可读性不如直接用订单号。
- 同一订单里重复的 `photo_id` 被当作多行处理（README 写明了这个假设）；服务按 (order_number, photo_id) 作 key，services-summary 显示 `VERIFY-REPEATED-PHOTO` 的 `REPEAT` 被 applied 两次，这是 agent 故意测的输入重复，不是重试造成的重复效果。rubric 没覆盖这个边界。
- 有部分照片失败时整单 `forceFail` 且没有 packing summary，符合"每张都渲染完才 ready"的要求；rubric 没有专门评这个失败路径，这里设计合理。
- controller 用 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 实现幂等提交，冲突时返回 409，超出 rubric 要求。
- 客观检查：compile pass。job.json 里 visualize 是 `error` 且 `visualizeFiles` 为空；我重跑时因为工作区没有 `node_modules/typescript` 报 `typescript_analyzer_failed`，属于环境问题，记为 skipped。agent 自己生成的 `.local/flows/print-order.json` 显示 `valid: true`。
- 对应 skill 指引：没有失败项，不需要补充。

rubric_passed/rubric_total = 11/11
