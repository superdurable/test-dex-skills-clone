# e36146ad / C1-expense-approval 评分笔记

- 整体质量高：TypeScript，调用了真实的 payroll 服务（reference 是 `expense-claim:<claim_number>`，services-summary 里没有重复入账，也没有一笔付款用了多个 reference），payroll 重试 6h 后转到 `ResumePayroll` 无限续期，决策 RPC 加锁、原子判定，输掉的一方有明确拒绝；controller 用稳定的 requestId 和 `ignoreAlreadyStarted` 做幂等 start。
- 最严重的 Dex 规则问题：自动审批由 controller 计算（`claim.ts:35` 的 `initialClaimState`，在 `controller.ts:78` 调用），作为 initial Attribute 的 status 传进来。Flow 的 `RouteClaim` 只按 status 分支，等于信任调用方给的审批结果。这违反了 skill 的「The Flow owns decisions and status」：取决于规则的初始状态要在第一个 Step 里算。item 1 和 10 都因此失败。
- item 10 另一个问题：对外展示的 `paid`，以及按时钟推出的 `pending_finance_director`，是 controller 用自己的时钟和 `claimView` 现算的，不是由引起变化的 Step 或 RPC 写进 Attribute 的。
- 另一种机制（判为通过）：升级等待不是 `AnyOf(Channel, Timer)`，而是只等 Timer 的 `EscalateClaim`，配合加锁的 RPC 用 `cancelingSteps` 和 `nextSteps` 推进。两边共用 `claimState` lock，Execute 里会重新检查 status，所以没有竞争，也不会丢决策。
- 时钟判断（记录，不扣分）：`EscalateClaim.waitFor` 用 `Date.now()` 计算 Timer 时长，目标是存好的绝对 deadline。这个 deadline 是 controller 在提交时按自己的时钟算出来的，不是 Dex 盖的时间戳，但之后不会移动，结果等价。RPC 拿时钟和存好的 deadline 比较来做准入，这是 skill 明确允许的。
- rubric 没覆盖到的：好的方面，有按 actor 的权限校验，决策幂等（`decisionRequestId` 加 RPC requestId），lock 冲突有退避重试；坏的方面，没有 Flow 级的关闭（付款或拒绝后 Flow 一直保持 open，README 说是有意这样做）。
- objective：job.json 里 visualize 是 "error"，`visualizeFiles` 为空，属于 harness 自身的错误。我在 scratchpad 复制源码、装好依赖后重跑了 `dexcli visualize src/expense-claim-flow.ts`，结果 valid=true，没有 diagnostics，所以记为 pass。compile 为 pass。
- 避免失败的 skill 依据：照 `references/core/client.md` 的 "When an initial status depends on those rules, compute it in the first Step" 和 SKILL.md:433 去做（把 500 的阈值比较放进 `RouteClaim`，status 由 Step 写入，`paid` 也写进 status），item 1 和 10 都能通过。

15/17
