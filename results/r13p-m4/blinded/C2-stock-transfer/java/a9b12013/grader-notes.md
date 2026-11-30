# a9b12013 C2-stock-transfer 评分笔记

- 整体质量高：CheckStock 作为 start Step 先读库存，不足时设 `REFUSED` 并 `gracefulComplete`；四个阶段各占一个 Step，各自 `totalDuration` 1 小时并 `onExecuteFailureProceedTo` 对应的 Undo Step；Undo Step 按倒序撤销（含失败阶段本身，靠服务的 no-op 语义），重试 1 天，耗尽后进 `ReversalIncomplete`。
- reference 设计正确：`transferId:<stage>` 与 `transferId:undo:<stage>`，跨重试和 Worker 重启稳定；services-summary 中 `applied_more_than_once`、`several_references` 都为空，日志里 `timeout_after_apply` 之后的重试都命中 `duplicate`。
- 调用的是真实提供的 warehouse 服务（`WarehouseApi.java`），没有自写替身；所有外部调用都在 Execute 中，没有 WaitFor，没有时钟或随机数决策。
- 状态用 `transfer-status` Attribute，启动时通过 `StartFlowOptions.addAttribute` 写入 `IN_PROGRESS`，四个值可区分；controller 用 `getAttributes` 读同一 Flow ID，启动带 `requestId` + `ignoreAlreadyStarted`。
- 最严重的 Dex 规则问题：无。
- 小问题（rubric 未覆盖）：重试时长可被环境变量 `STAGE_RETRY_LIMIT_SECONDS`/`REVERSAL_RETRY_LIMIT_SECONDS` 覆盖，默认值是业务值，属于测试旋钮，可接受但会让业务预算依赖部署配置。
- 小问题：未传 `transferId` 时 controller 用 `UUID` 生成，调用方重发同一请求（无 transferId）会启动第二个转账；rubric 将此列为可接受替代。
- 小问题：stock check 本身失败 1 小时后标为 `FAILED`（`GiveUpBeforeChanges`），prompt 未规定，合理。
- 小问题：SDK 1.45.2 的 `onExecuteFailureProceedTo` Javadoc 写恢复 Step 收到 `null` 输入，而 skill 写收到失败 Step 的原输入；本解按 skill 依赖原输入，日志中 reversal 带有正确 transfer_id，说明运行时行为与 skill 一致（SDK 文档疑似过时，非本解问题）。
- 小问题：`unwind` 在成功路径里先写 `IN_PROGRESS` 再写 `FAILED`，前一次写入多余但无害（Attribute 随决策一起提交）。
- 对应 skill 指引：无失败项。

14/14
