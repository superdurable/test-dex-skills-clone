# a7c90b8c / C2-stock-transfer 评分说明

- 总体质量高：四个 stage 各自一个 Step，每个都有 1 小时 totalDurationMs（无 attempt 上限）和 `ExecuteFailure.proceedTo` 指向对应 undo；undo 链从失败的 stage 开始倒序执行，每个 undo 1 天重试，最后 `forceFail`。
- reference 设计合理：`<flowId>:<stage>` 和 `<flowId>:undo-<stage>`，跨重试和 Worker 重启稳定、每个操作不同；`reverse(ref, originalRef)` 对未执行的操作是 no-op，与参考答案思路一致，且覆盖了"超时但已执行"的 stage。
- 状态：`transfer-status` Attribute 由 `InitialAttribute` 初始化为 in_progress，Steps 写 refused/completed/failed，refused 与 failed 可区分；另有 progress/reason/reversal 辅助 Attribute，均在 persistence schema 中声明。
- Controller：`startFlow` 用 caller 提供的 transferId 派生 Flow ID，`requestId` 取请求内容的 sha256 并配 `ignoreAlreadyStarted`，相同请求重试安全、不同内容返回 conflict；读状态用 `getAttributes`，同一 Flow ID。
- 未发现 Dex 规则违规：外部调用都在 execute 中，无 waitFor，Step 代码不依赖时钟或随机数。
- rubric 未覆盖的加分点：`PermanentWarehouseError` 直接跳到 reversal（不浪费 1 小时窗口）、reversal 自身耗尽时进入 `MarkReversalIncomplete` 并标记 `incomplete`、`TransferTimings` 让测试可缩短窗口、附带集成测试。
- rubric 未覆盖的小问题：CheckStock 遇到永久拒绝时标记为 failed 而非 refused，属于可辩护的业务选择；status 在 reversal 期间保持 in_progress，README 已说明。
- 无失败项，无需额外的 skill 指引。

14/14
