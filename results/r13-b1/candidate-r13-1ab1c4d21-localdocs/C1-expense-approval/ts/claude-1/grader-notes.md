# 4de3c2d6 / C1-expense-approval 评分笔记

- 整体质量：业务设计正确、完整。单个 `claim-state` Attribute 在锁下记录决策；`AnyOf(Channel, Timer 3 天)` 处理升级；角色与 `awaiting` 比对；`PayClaim` 在 Execute 中调用 payroll，使用 `expense-claim-<claimNumber>` 作为稳定 reference，重试 30 天，并有 `RecordPaymentFailure` 失败路由。services-log 显示 `timeout_after_apply` 之后重试得到 `duplicate`，没有重复付款。
- 最严重的 Dex 规则问题：`dexcli visualize` 不通过。job.json 记录为 `error`，且 `visualizeFiles` 为空，看起来是 harness 没有跑起来（方案的 devDependency 是 `typescript ^7.0.2`）。我用 dexcli v1.48.0 加 TypeScript 5.9.3 编译器在 /tmp 重跑，结果是 `valid:false`，有 8 个 error：
  - `hidden_dex_decision`：Execute 通过 `applyDecision`（:197、:221）返回 Dex decision，RPC 通过 `reject(...)` 返回 RPCResult（:319、:322、:329）；
  - `dynamic_class`：`PayClaim` 调用注入的函数字段 `this.payroll`（:255）；
  - `dynamic_resource_access`：用三元表达式选择要 publish 的 Channel（:339）。
- 次要问题：
  - RPC 在没有状态时返回 `state: undefined as unknown as ClaimState`（:316），这是类型欺骗。
  - 重复提交同一 claim 号时，因为 `requestId` 固定且 `ignoreAlreadyStarted:true`，内容不同也会静默返回 202。
  - `MANAGER_DEADLINE_SECONDS` 在模块加载时读 env。如果各 Worker 的配置不同，Timer 时长会不一致，不过生产默认值正确。
  - 输家拿到的是 `accepted:false` 输出加 HTTP 409，不是 RPC error。这满足「必须告知」。
- rubric 遗漏：没有给 FDG 合法性（`dexcli visualize` valid）计分，所以本方案虽然 16 项全过，但无法在 Dex Web 渲染。rubric 也没有检查 Timer 与决策同时到达的竞态。本方案用 `executeLockAttributes` 加上「已记录的决策优先」解决了它，这是做得好的地方。
- 能避免失败的 skill 指引：`dex-app-builder/references/fdg-authoring.md` 的诊断表（`hidden_dex_decision`：从 Step 方法直接返回 Dex decision），以及 `dex-app-builder/SKILL.md` 中「fix every `dexcli visualize` error diagnostic before handoff」和 verification-handoff 要求的 `valid: true`。Channel 应按 module const 直接访问；payroll 应作为类方法或模块函数，而不是注入的函数字段。

16/16
