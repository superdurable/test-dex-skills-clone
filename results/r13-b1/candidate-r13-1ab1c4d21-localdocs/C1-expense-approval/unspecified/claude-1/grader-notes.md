# f9d1aa69 / C1-expense-approval 评分说明

- 总体：TypeScript 实现，业务行为完整且正确。单一 `claim-state` Attribute 加锁的 `decideClaim` RPC 同时完成"校验角色 + 记录决定 + 启动 Reimburse/CloseRejected + 取消 ManagerDeadline"，并发和升级竞态都由同一把锁串行化；payroll 调用在 `Reimburse.execute`，reference 为 `expense-claim-<claimNumber>`，6h 重试后进入 `PaymentStalled` 等 1h 再回到支付，覆盖"停机数小时"。services log 中 C4 的 timeout_after_apply / unavailable / duplicate 序列只用一个 reference，没有重复支付。
- 第 2、3 项按替代机制通过：没有用 `AnyOf(Channel, Timer)`，而是 Timer-only 等待 Step 加"RPC 取消该 Step 并直接推进"；锁保证 Timer 获胜后经理的决定被拒、决定先提交时 Execute 看到已决状态后 deadEnd，保证与参考设计相同。升级后 Flow 没有活动 Step，只等 RPC（skill step.md 允许 DeadEnd 后 Flow 继续运行）。
- 最严重的问题（rubric 未计分）：`dexcli visualize` 实际失败。harness 记录为 error，原因是工作区没有 node_modules，analyzer 找不到 typescript。我在 scratchpad 安装 typescript@5.9.3，用 NODE_PATH 重跑，没有改工作区，得到真实的 error：`dynamic_class` 和 `unknown_step_target`。根因是 Step 之间用闭包 `() => this.reimburse` 和构造函数注入互相引用作为 `goTo` 目标（src/expense-claim-flow.ts:97-98,158,193,225-227）。遵守 skill `typescript/primitives.md` 的规则就能避免：movement target 要用 Step class、已注册实例或 `new StepRef("StepType")`，后定义的 Step 要用 `StepRef`。
- 其他小问题（未计分）：`decidedAt` 在 Step Execute 中取 `new Date()`，只作记录，不参与决策；`ignoreAlreadyStarted` 让同一 claimNumber 带不同数据的重复提交也静默返回 202；controller 的 `/escalate` 用 `StepExecutionId.of("ManagerDeadline")` 调 skipTimer，ID 格式可能不对，但它只是测试入口。
- rubric 漏掉的：没有把 visualize/FDG 可分析性列为计分项，所以这次失败没有扣分；"Each value is set by the Step or RPC that causes the change"在单一复合 Attribute 设计下也容易通过。
- 结果：17/17
