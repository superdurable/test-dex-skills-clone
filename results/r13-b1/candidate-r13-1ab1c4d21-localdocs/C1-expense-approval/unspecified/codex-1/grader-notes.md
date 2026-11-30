# 18ce0110 C1-expense-approval 评分说明

- 总体：TypeScript 方案质量高。单个 claim Attribute 加一个 decision Channel，按金额分流，AnyOf(Channel, Timer) 升级，总监无期限等待，RPC 在 Attribute 锁下判定和关窗，支付在 Execute 中用 `expense-claim:<claim_number>` 作稳定 reference，4h 重试后经失败路由循环重试，controller 走 startFlow / invokeRPCWithOptions / getAttributes。服务日志 27 次请求，无重复 apply，无多 reference。
- 客观结果：job.json 的 visualize 为 error（visualizeFiles 为空），原因是 harness 环境找不到 typescript 包。我用 NODE_PATH 指向已有的 typescript 5.9.3，在 scratchpad 输出重跑 `dexcli visualize src/expense-claim.ts`：valid=true，无 diagnostics，因此记 pass；workspace 未改动。
- 最值得注意的 Dex 规则点（未扣分）：`AwaitManager.waitFor` 用 `Date.now()` 按 controller 提交时写入的 `manager_deadline` 计算 Timer 时长；`decide` RPC 用 Worker 时钟对比该截止时间来切换角色。截止时间只计算一次、不按轮次重算，符合 skill「deadline 由应用计算并存进 Attribute，硬截止由 reply RPC 对比时钟」的写法，结果等价；但截止时间的锚点是 controller 本地时钟，而不是 Dex 记录的 Flow 开始时间，多机时钟偏差会让截止时间轻微漂移。
- AwaitManager.execute 不检查 `hasTimerFired`，改为在锁下按状态判断（未决即升级），与 RPC 共用锁，等价且没有竞争。
- rubric 未覆盖的不足：paid/rejected 后用 deadEnd 让 Flow 永远保持运行（README 称作 idle entity Flow），从不完成；自动批准的 approved 状态由 controller 在 start 时用 InitialAttribute 写入，500 阈值在 RouteClaim 和 initialClaimAttribute 里重复了一次；controller 的 claimView 用本地时钟叠加展示 pending_finance_director。
- rubric 未覆盖的优点：stable requestId 加 ignoreAlreadyStarted 处理重复提交，详情不同时返回 409；决策带 operation_id，锁冲突时有界重试，Flow 关闭后按记录的决定回答；payroll 回执校验 reference 一致性。
- skill 指引：若按 core/step.md 的 GracefulComplete 收尾，并按 SKILL.md 用 Context 的 Flow 开始时间做截止时间锚点，就能消除以上两点。
- 17/17
