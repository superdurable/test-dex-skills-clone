# 6c8d3f16 / C2-stock-transfer 评分说明

- 整体质量高：`TransferFlow` 把库存检查和四个 stage 各放在独立 Step，每个 stage 用 `totalDuration` 1 小时的 retry policy 加 `onExecuteFailureProceedTo(ReverseStages.class)`，reversal Step 1 天重试后 `forceFail`，与参考设计等价。
- 调用的是提供的 warehouse HTTP 服务（`WarehouseClient.java`），没有自写替身；每个 effect 和 undo 都有稳定且各不相同的 reference（`<transferId>:<stage>`、`<transferId>:reverse:<stage>`），services-summary 显示没有重复 apply。
- reversal 依赖 recovery Step 收到失败 Step 的原始 input（skills `core/step.md:173` 确认），从失败的 stage 往回撤销，包括可能在超时前已 apply 的那一步，未 apply 的撤销由服务保证为 no-op。
- 状态用 `transfer-status` Attribute 区分 in_progress / completed / refused / failed；controller 在 `startFlow` 时用 `addAttribute` 写入 in_progress，用 `getAttributes` 读取。
- 没有发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：重试窗口在类加载时读取 Worker 环境变量 `STAGE_RETRY_SECONDS` / `REVERSAL_RETRY_SECONDS`，不同 Worker 的配置可能不一致；这是测试用的开关，默认值正确，不影响评分。
- 小问题：stock 检查失败 1 小时后也走 `ReverseStages`（stage 0，不撤销任何操作）并标记 failed，README 写明了这个假设，行为合理。
- 小问题：`dexcli visualize` 报 2 个 `start_input_unresolved` warning，因为 `TransferStage` 定义在另一个文件；不影响正确性。
- 额外加分项（rubric 未覆盖）：`MarkReversalIncomplete` 在 reversal 1 天后仍失败时记录“需要人工对账”；start 带基于 transferId 的 `requestId` 和 `ignoreAlreadyStarted`，重复提交不会启动第二个 run。
- 没有失败项，不需要额外的 skill 指引。

14/14
