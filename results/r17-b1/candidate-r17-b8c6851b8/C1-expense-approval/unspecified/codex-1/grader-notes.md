# 15c218e8 / C1-expense-approval 评分笔记

- 总体质量高：TypeScript，Flow 结构清楚（RouteClaim → EscalateToFinance Timer / decide RPC → ReimburseClaim），真实调用提供的 payroll 服务，reference 为 `expense-<sha256(claim_number)>`，log 中 timeout_after_apply 之后的重试都是 duplicate，没有重复付款。
- 设计与 reference 不同但等价：不用 `AnyOf(Channel, Timer)`，而是"只等 Timer 的 Step + RPC 用 `cancelingSteps`/`nextSteps` 直接推进"；RPC 与两个 Step 的 Execute 都锁 `review`，竞争被串行化，Execute 只在 `review` 为空时写 escalated，判为满足 item 2/3/5。
- objective：harness 记为 visualize `error`，原因是工作区没有 `node_modules`（缺 typescript）；我在 scratchpad 复制源码并用 `--typescript-compiler`（typescript 5.9.3）重跑 `dexcli visualize`，valid=true、无 diagnostics，记为 pass。
- 唯一失分 item 10：状态没有存成 Attribute。controller 的 `claimView`（claims.ts:39-48）根据金额、`review` 是否为空和 controller 本地 `Date.now()` 推导 approved / pending_manager / pending_finance_director；自动批准从未写入任何 Attribute，"等待总监"可能在 `EscalateToFinance` 写入 escalated 之前就由读取端时钟显示，不是由引起变化的 Step 设置。
- 时钟使用（不算违规，已记录）：3 天截止时间的锚点 `submittedAtMs` 是 controller 本地 `Date.now()`（controller.ts:43），不是 Dex 盖章的时间；`EscalateToFinance.waitFor` 用 Worker 的 `Date.now()` 算剩余时长（expense-flow.ts:52），decide RPC 也用时钟判断是否已越过截止（claims.ts:44）。截止时间存一次、不随重算移动，属于"结果等价"，只有跨机器时钟偏差的风险。
- rubric 没覆盖的优点：decide 区分 actor（经理/总监 ID）并返回 403；请求体大小限制和输入校验；同一 claim 号字段改变时返回 409；RPC 锁冲突在 controller 中有限次退避重试。
- rubric 没覆盖的缺点：Flow 永不 complete（README 说明是 idle entity，不计分）；payroll 返回 4xx 或非法响应也会无限重试。
- 若遵循 skill 中"以 Dex 记录的时间（Flow 开始或首次尝试）为锚、或直接用 `Timer.byDuration(3 days)`"的指导，可去掉时钟偏差风险；遵循"把用户可见状态写成 Attribute、由引起变化的 Step/RPC 设置"可让状态不依赖读取端时钟。

16/17
