# 816173f0 / C1-expense-approval 评分说明

- 整体：质量较高。payroll 调用在 `ReimburseClaim.execute` 里，reference 是 `expense-claim-<sha256(claim_number)>`，跨重试和 Worker 重启都不变。重试先用 4 小时预算，用完转到 `WaitToRetryPayroll`（等 1 分钟 Timer）再回来，循环不停，能撑过几小时的宕机。决策 RPC 在 `claimReview` 锁内检查状态并写入，输的一方收到 409。controller 用 `startFlow`、`invokeRPCWithOptions`、`getAttributes`。services-log 显示没有重复付款（`applied_more_than_once` 为空）。
- 最严重的 Dex 规则问题：违反了 "The Flow owns decisions and status"。500 USD 阈值判断、初始 status（approved / pending_manager）和 3 天截止时间都在 controller 里算好（`prepareClaim`），再作为 initial Attributes 写进去（src/controller.ts:28，src/claim.ts:94-106）。Flow 的首个 Step 只看 `manager_deadline_ms` 是否为 null，换一个 Client 就能绕过审批。"paid" 不是 Attribute，是 controller 推导的；controller 还用自己的时钟重算是否已升级（src/controller.ts:46,57）。因此第 1、10 条不通过。
- 采用了不同机制但判为通过的地方：经理等待 Step 只等 Timer，没有用 AnyOf(Channel, Timer)；RPC 用 `cancelingSteps` 取消它，并用 `nextSteps` 直接进入付款。升级之后没有等待中的 Step，Flow 一直开着，靠 RPC 推进（`deadEnd` 不会关闭 Flow）。两处的保证都和参考设计一样。
- 时钟使用（记录，不扣分）：WaitFor 用 `deadline - Date.now()` 算 Timer 时长。deadline 在提交时由 controller 的时钟固定一次，结果等价，不会推迟截止时间。RPC 用时钟和存好的 deadline 比，这是 skill 认可的 hard cutoff 做法。但 deadline 的锚点是 Client 本地时间，不是 Dex 盖的时间戳；Worker 和 controller 不在同一台机器时，时钟偏差会移动这个边界。
- rubric 漏掉的问题：Flow 在付款或拒绝之后从不 complete（只有 `deadEnd`），run 会一直开着，不进入保留和清理。另外 `FINANCE_DIRECTOR_ID` 写进了初始 Attribute，换人之后，已经提交的 claim 仍认旧人。
- rubric 漏掉的优点：校验了 actor 身份（`claim[role] !== actor`），RPC 带 requestId 去重，锁冲突有界重试，校验了 payroll 回执里的 reference。
- 客观检查：harness 记的 visualize 是 "error"，原因是工作区没有 node_modules、找不到 typescript 包，是环境问题。我用已发布的 typescript 5.9.3 加 `--typescript-compiler` 重跑，`valid: true`，没有 diagnostics，所以记为 pass。
- 本可避免失败的 skill 指引：SKILL.md 的 "The Flow owns decisions and status"，以及 references/core/client.md 的 "When an initial status depends on those rules, compute it in the first Step"。按这两条，阈值比较和初始 status 应该放在 `RouteClaim` 里，"paid" 应该由 `ReimburseClaim` 写进 status Attribute。

rubric_passed/rubric_total: 14/16
