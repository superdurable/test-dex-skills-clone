# C2-stock-transfer / run 55235545 评分说明

- 整体质量高：CheckStock 先读库存，不足时设 REFUSED 并 gracefulComplete；四个阶段各自是一个 Step，`stageOptions()` 统一 `totalDuration(1h)` + `onExecuteFailureProceedTo(ReverseTransfer.class)`；ReverseTransfer `totalDuration(1 day)`，耗尽后进 ReversalAbandoned 标 FAILED 并 forceFail。
- 补偿设计：`transfer-stage` 记录"正在尝试的阶段"，补偿从该阶段倒序撤销到 DISPATCH_NOTE，连失败阶段一起撤销（覆盖"超时但已生效"），依赖 `reverse()` 对未生效操作为 no-op，等价于参考答案的"全部 undo、未做则 no-op"。
- 引用：`flowId + "-" + stage` 与 `flowId + "-undo-" + stage`，跨重试和 Worker 重启稳定、每个操作各不相同，符合 skill 中 `context.getFlowId() + "-charge"` 的幂等规则。
- 状态：`transfer-status` Attribute 区分 IN_PROGRESS/COMPLETED/REFUSED/FAILED，启动时通过 `addAttribute` 写入初值，controller 用 `client.getAttributes` 读取，关闭后仍可读。
- 未发现 Dex 规则违规。heartbeatTimeout 均不小于 executeMethodTimeout（30s/60s，2min/3min），符合 Java primitives 中的心跳规则；补偿循环还会 recordHeartbeat。
- 小问题（rubric 未覆盖）：ReverseTransfer 在同一次尝试里先写 REVERSING 再写 FAILED，中间值不会被看到，属无效写；CheckStock 重试耗尽也路由到 ReverseTransfer，原因文案写"all earlier changes reversed"，虽无副作用但对员工有误导。
- 小问题（rubric 未覆盖）：库存检查与扣减不是原子的，检查后库存被别的转移消耗时仍会扣减；需求未要求，参考答案也如此。
- 加分项（rubric 未覆盖）：controller 用完整请求的 SHA-256 作为 `requestId` 并 `ignoreAlreadyStarted(true)`，重试启动能挂到原 run，同 transferId 不同请求返回 409 冲突。
- 客观检查：编译通过；`dexcli visualize` 通过，仅 2 个 `start_input_unresolved` 警告（TransferRequest 定义在另一个文件），不影响正确性。
- 无失败项，无需对应 skill 指引。

rubric_passed/rubric_total: 14/14
