# b275d579 / C2-stock-transfer 评分说明

- 总体质量高：start Step `CheckSourceStock` 先读库存，不足时设 `transfer-status=refused` 并 `gracefulComplete`；四个阶段各自一个 Step、各自 1 小时 `totalDurationMs` 重试，并通过 `ExecuteFailure.proceedTo` 路由到 `ReverseTransfer`（1 天重试）。compile 与 `dexcli visualize` 均通过，无诊断。
- 回滚设计：用 `transfer-stage` Attribute 记录"正在尝试的阶段"（由上一个 Step 提交），回滚时从该阶段倒序到第一个阶段；失败阶段可能已在超时前生效，所以也撤销它，依赖 `reverseOperation` 对未发生的操作是 no-op。顺序与幂等都正确。
- 幂等引用：`<transferId>:<stage>` 与 `<transferId>:reverse:<stage>`，Flow ID 即 transferId，跨重试和 Worker 重启稳定、每个操作不同。
- 状态：controller 用 `InitialAttribute` 在启动时写 `in_progress`，Steps 写 `refused/completed/failed`，Client 通过 `getAttributes` 读取，四种状态可区分。
- 最严重的 Dex 规则问题：未发现。
- 小问题（rubric 未覆盖）：`reverseOperation(originalRef, reversalRef)` 是方案自行假设的仓库接口（题目只说每个操作接受 reference），README 已写明假设；回滚 1 天后仍失败时 `MarkReversalIncomplete` 也写 `failed`，与"已完整回滚的 failed"只能靠 `transfer-detail` 区分，员工看状态值无法分辨库存是否已恢复。
- `CheckSourceStock` 读库存重试耗尽时也进入 `ReverseTransfer` 并标记 `failed`（没有阶段需要撤销），合理。
- 加分项（rubric 未覆盖）：controller 用完整请求哈希作为 `requestId` 加 `ignoreAlreadyStarted`，重复提交可附着、改动内容会被拒绝；校验 source 与 destination 不同。
- 无失败项，无需追溯 skill 指引。

rubric: 14/14
