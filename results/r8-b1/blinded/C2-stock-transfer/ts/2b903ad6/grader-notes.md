# C2-stock-transfer / 2b903ad6 评分笔记

- 总体质量高：先查库存（不足则 `refused` 并 gracefulComplete），四个阶段各自一个 Step，`executeRetry` 总时长 1 小时，`ExecuteFailure.proceedTo(BeginReversal)` 进入补偿；`ReverseTransfer` 从失败的阶段本身开始逆序撤销，重试总时长 1 天，最后 `forceFail` 并写 `failed`。
- 幂等引用 `${flowId}:${stage}` / `${flowId}:${stage}:undo`，Flow ID 由 transfer ID 推导，跨重试和 Worker 重启稳定；`transfer-state` Attribute 区分四种状态，Controller 用同一 Flow ID start 和 `getAttributes` 读取。compile 与 visualize 都通过。
- 最值得商榷的 Dex 规则问题：额外自建了 `transfer-deadline` Attribute，在 Execute 里用 `Date.now()` 与之比较来决定 goTo BeginReversal / forceFail（transfer.ts:47-49,98,123,244）。它与 retry 预算重复，属于基于时钟的分支；skill 允许"用时钟比较已存储的截止时间做校验"，且触发补偿的主路径仍是 retry 耗尽路由，所以第 13 项判 pass，但这是多余的复杂度。按 SKILL.md "Deadlines that trigger work are durable Timers" 和 "retry total duration 决定是否再调度" 的指引，直接依赖 `totalDurationMs` 即可。
- `ReverseTransfer` 在一个 undo 失败后仍继续执行更早阶段的 undo，再整体抛错重试：最终一致，但中间可能出现源仓库已加回、目的仓库尚未扣回的短暂重复库存。rubric 未覆盖这种中间状态。
- `ReverseTransfer` 单次 attempt 最多 4 次各 10s 的调用、未设置 `heartbeatTimeoutMs` 也未发 heartbeat；真实服务较慢时可能撞上默认 heartbeat timeout（未在已安装 SDK 中核实默认值，fake 立即返回所以不影响本例）。skill "Silent calls need a higher heartbeat timeout" 覆盖此点。
- rubric 未覆盖的加分项：失败阶段本身也被补偿（符合 "Compensation starts with the failed Step"）；库存检查重试耗尽走 `FailStockCheck` 显示 `failed/unnecessary`；start 用确定性 requestId + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 去重；README 写明假设。
- rubric 未覆盖的减分项：自建截止时间 Attribute 及控制器用 `Date.now()+HOUR` 初始化，增加理解成本。

rubric_passed/rubric_total: 14/14
