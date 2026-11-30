# ccf09afe / C4-budget-revision 评分笔记

- 整体质量高：TypeScript 编译和 `dexcli visualize` 都通过（0 warning）。Step 拆分清楚，open、compute、save 各自 `maximumAttempts: 2`，并通过 `ExecuteFailure.proceedTo` 走到失败记录。save 的输入带上 `balanceCents`，所以重试 save 时不会重新 compute。
- 设计和参考答案不同：没有用 token Channel，用的是“单消费者队列”。各部门的 check 把结果发布到 `approvalQueue`，由唯一的 `TakeApprovalResult` 循环逐个取出，依次执行 open、compute、save，然后经 `RecordAdjustmentOutcome` 回到队列。全 Flow 只有这一个循环分支会进入 open 到 save 这段，所以互斥是持久的，等价于只有一个 token，也没有竞争。按评分规则 2，第 2、4、5、7 项按这个替代机制判为通过。
- 没有发现违反 Dex 规则的问题：WaitFor 只等 Channel；`now()` 只在 Execute 里调用；`progress` Attribute 只由单一循环分支写；没有任何取消；schema 声明完整。
- rubric 没覆盖到的优点：check 失败的部门也经过同一个队列记录，`startedAt` 为 null，语义清楚；空 round 直接完成；open 读取的是 Flow 内已提交的余额，满足“基于上一次保存的结果计算”；controller 用 `requestId` 和 `IdReusePolicy.DISALLOW` 让 start 幂等。
- rubric 没覆盖到的小问题：审批 check 写成同步 Execute（超时和心跳都是 6 小时），一个 worker 槽会被占用好几个小时；用异步回调加 Channel 更合适，不过不算违反规则。第 2、4、5、7、9 项的文字假设了 token 机制，单消费者设计要靠“替代机制”条款才能评分，建议 rubric 明确把这种设计列为可接受的替代方案。
- skill 方面：没有失败项。`patterns.md` 里的 Critical section 配方（token、handoff、每个出口都归还）和这个方案的保证相同。

rubric_passed/rubric_total = 14/14
