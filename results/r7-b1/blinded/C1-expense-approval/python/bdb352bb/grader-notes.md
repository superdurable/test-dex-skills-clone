# bdb352bb / C1-expense-approval 评分说明

- 整体质量高：一个 Flow 对应一张报销单（Flow ID = claim number），`AnyOf(Channel, Timer 3 天)` 升级，财务总监的等待没有 Timer，`decide_claim` 是锁 `STAGE` 的事务 RPC，等待 Step 的 Execute 也锁 `STAGE`，完整实现了 skill 里的 "Close a reply window with an Attribute lock"，还用 `TakeLateManagerDecision` 处理了“Timer 赢了但经理决定已提交”的竞态。
- 付款放在 Step Execute 里，reference 稳定（`expense-claim-<claim number>`），重试 7 天，用尽后转到 `PaymentNeedsAttention` 等操作员重试，没有吞掉错误。
- 控制器：`start_flow` 带完整 request ID、`ignore_already_started`、`IdReusePolicy.DISALLOW` 并捕获 `FlowAlreadyStartedError`；决定通过 `invoke_rpc`，状态通过 `get_attributes` 读取。
- 最严重的 Dex 规则问题：`PaymentNeedsAttention.wait_for`（flow.py:225）写了 Attribute `PAYMENT_NOTE`。dex-app-builder SKILL.md 的 "No mutation in WaitFor" 规定 WaitFor 除 Step execution local value 外不写任何 Dex 状态；应在失败路径上先加一个只有 Execute 的 Step 写 `PAYMENT_NOTE`，再进入等待重试的 Step。
- 次要问题：`dexcli visualize` 报 `lock_requirement_not_declared`（`decision` 在 RPC 里读写，没有声明锁要求）；实际上所有写 `DECISION` 的地方都持有 `STAGE` 锁，逻辑安全，但声明不完整。
- 次要问题：`retry_payment` RPC 不检查当前是否在 `PaymentNeedsAttention`，提前发布的消息会留在 Channel 里，下次进入等待时立刻被消费，绕过人工确认。
- 次要问题：`decide_claim` 接受后 `STAGE` 仍是 PENDING_* 直到 Step 执行，短时间内读到的状态滞后；`submit_claim` 对已完成的报销单再次提交时 `wait_for_step_completion` 的行为没有处理。
- rubric 没覆盖的优点：校验 actor_id 是指定审批人、金额用整数美分、demo 用 `skip_timer` 测试升级而不缩短 3 天。rubric 没覆盖的缺点：WaitFor 写 Dex 状态（item 14 只检查外部系统）。
- 若遵循 SKILL.md "No mutation in WaitFor" 与 visualize 的锁声明提示，可避免上述问题。

16/16
