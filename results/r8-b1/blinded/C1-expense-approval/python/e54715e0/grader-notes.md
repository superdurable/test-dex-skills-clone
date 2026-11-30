# e54715e0 / C1-expense-approval 评分说明

- 整体质量高：`ClassifyClaim` 按 `> 500 USD` 分支；`AwaitManager` 用 `AnyOf(Channel ForOne, Timer)` 等 3 天，`AwaitFinanceDirector` 只等 Channel；`record_decision` RPC 在 `claim-state` 锁下检查状态、写结果并 publish，正确实现"先锁 Attribute 再关窗口"模式。
- 支付在 `ReimburseClaim.execute`，reference 用 `context.flow_id`（由 claim number 哈希得到），重试 7 天后进入 5 分钟 Timer 冷却再回到支付，能覆盖数小时宕机。
- Timer 时长按 `flow_started_at + 3 天 - now` 计算，RPC 用同一截止时间拒绝过期的 manager 决定；skill 明确允许"计算 schedule"和"用时钟比较已存截止时间做校验"，不算确定性违规。
- controller：`start_flow` 用稳定 request_id + `ignore_already_started` + `IdReusePolicy.DISALLOW`，同一 claim 重复提交返回原 run，改了内容则报冲突；`invoke_rpc` 结果中 `accepted=false` 会打印原因并 exit 1；状态用 `get_attributes` 读取。
- 未发现严重 Dex 规则违规。小问题一：`claim-state` 未声明 `writes_require_lock`（visualize 警告），但实际所有写入方都持有 `STATE.lock()`，没有丢失更新风险。
- 小问题二："paid" 状态没写进 `claim-state`，而是由 controller 从 `payment-number` 是否存在推导；Dex Web 等其他读者看到的是 `approved` + payment number。rubric 第 10 条没要求 paid 是独立的状态值，因此判通过。
- 小问题三：拒绝结果以 `accepted=false` 的 RPC 返回值表达，而不是抛错；调用方能看到，满足"必须被告知"，但 rubric 对"error"的措辞可更明确。
- rubric 未覆盖的优点：决策 RPC 用稳定 request_id 支持超时后重试取回结果；Timer 赢而决定已提交时仍按已提交决定处理（符合 step.md "Execute 中先检查哪个 Condition 赢" 的指导）。
- 若遵循 skill 的 "Declared lock requirements"（testing.md）给 `claim-state` 声明锁要求，可消除 visualize 警告。

rubric_passed/rubric_total: 16/16
