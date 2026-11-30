# 358f089c grader notes

- 整体质量高：TypeScript，结构接近参考设计（status 锁 + 检查 + publish、AnyOf Channel/Timer、单一支付 Step、稳定 reference、30 天重试加失败路由），controller 通过 startFlow/invokeRPC/getAttributes 完成全部动作。
- 唯一失败（item 2）：`src/demo.ts:19` 用 `managerDeadlineMs: 4_000` 把 3 天业务期限缩短来演示升级路径，而不是用 Client 跳过 Timer；`AwaitManagerDecision.execute` 用 status 推断期限已到，没有显式 `hasTimerFired`（`src/expense-claim-flow.ts:133-137`）。在共享锁下这个推断是安全的，但不符合 skill 写法。
- 最严重的 Dex 规则偏离：上面这一条（`core/patterns.md:528`、`:530`）。没有发现确定性或副作用位置的违规。
- rubric 没覆盖的优点：decision 记录 actor/role/comment，manager 身份在 RPC 内校验（`:249`），支付失败有 RecordPaymentFailure 路由，ID 复用有 requestId 指纹区分同一提交和冲突提交。
- rubric 没覆盖的问题：Flow 构造函数暴露可配置的期限，使不同 Worker 配置可能不一致；拒绝结果以 `accepted:false` 输出而不是错误返回，属于可接受的替代。
- 能避免失败的 skill 指引：`dex-sdk/references/core/patterns.md` Deferred choice 一节（"Check the Timer explicitly in Execute"；"Test the deadline branch by skipping the Timer with the Client, not by shortening the business deadline"）。

16/17
