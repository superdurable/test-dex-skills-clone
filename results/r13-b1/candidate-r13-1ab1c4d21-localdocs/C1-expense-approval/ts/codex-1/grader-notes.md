# f0a199db / C1-expense-approval 评分笔记

- 总体质量高：TypeScript 解答调用真实 payroll 服务，reference 为 `${flowId}:payroll`，在 Execute 中支付，24h retry 加 `WaitToRetryPayroll` 循环覆盖长时间宕机；服务日志显示每个 claim 只有一个 reference，timeout_after_apply 之后都是 duplicate，没有重复付款。
- 客观检查：compile pass。harness 的 visualize 结果是 "error"（工作区没有 node_modules，报 `typescript_analyzer_failed`，属于环境问题）；我用 scratchpad 里安装的 typescript 设 NODE_PATH 重跑 `dexcli visualize src/expense-claim-flow.ts --lint app`，valid 且无诊断，记为 pass。
- 设计和参考答案不同：决策不走 Channel 加 `AnyOf`，而是由单个 `decide` RPC 锁 `review` Attribute、检查状态和角色、直接写 approved/rejected，并用 `cancelingSteps` 取消 `EscalateReview`、用 `nextSteps` 启动 `ReimburseClaim`。这符合 skill 的 "Close a reply window with an Attribute lock" hard cutoff 写法，保证不弱于参考答案，所以 item 2/3 判 pass。
- 没有严重的 Dex 规则违例。需要注意的点（不扣分）：`EscalateReview.waitFor` 用 `deadlineMs - Date.now()` 计算 Timer 时长，截止时间锚定在 controller 提交时的本地时钟（不是 Flow start time），但存进了 Attribute，不会移动，属于结果等价；更好的做法是锚定在 Context 的 Flow start time。
- 500 USD 阈值的比较放在 `initialAttributes`（由 controller 在 start 时调用，随 start 原子写入），不在早期 Step 里；`RouteClaim` 再按状态分支。效果等价。
- rubric 没覆盖到的优点：`RouteClaim` 能处理 start 之后、RouteClaim 执行之前就到达的决策（`approved && !decision` 判断），避免重复启动支付；controller 带 Idempotency-Key 转 requestId，start 带 requestId。
- rubric 没覆盖到的弱点：最终状态里没有单独的 "paid" 值，要从 payment number 是否存在推导；有效的 pending_finance_director 由 controller 按时钟推导，在 Timer 触发前和 Attribute 有短暂差异。
- 没有失败项，因此不需要为失败项指出对应的 skill 指引。
- 16/16
