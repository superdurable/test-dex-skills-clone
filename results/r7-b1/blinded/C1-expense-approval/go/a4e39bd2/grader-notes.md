# a4e39bd2 / C1-expense-approval 评分笔记

- 整体质量高：一个 `ExpenseClaimFlow`，用一个 `claim-state` Attribute 加 `decision-wake` Channel；阈值、3 天 `AnyOf`+`Timer` 升级、财务总监无期限等待、`IsTransactional`+`LockAttribute(claimState)` 的决定 RPC、以 Flow ID 作支付 reference 都正确。`awaitManager` 也锁住 `claimState`，并且先看已记录的决定再看 `HasTimerFired`，Timer 与决定同时到达的竞争处理正确。
- Controller 很完整：`StartFlow` 带 claim 哈希 `RequestID`、`AlreadyStarted.IgnoreError` 和 `IDReuseDisallow`（相同请求幂等，不同请求返回 409）；`InvokeRPC` 遇到 `RPCLockConflictError` 有限重试，拒绝时返回 409；用 `GetAttributes` 读取状态。
- 最严重的 Dex 规则问题（不算违规，较轻）：`recordClaim` 和 `payClaim` 对 `claim-state` 做 read-modify-write，但没有声明 RPC 和 `awaitManager` 用的那把锁。`dexcli visualize` 因此报出 `lock_requirement_not_declared`。按现在的状态机，这两个写入时 RPC 只会读到非 awaiting 状态，不会写，所以不会丢更新。但这违反了 skill 的 "Locks are cooperative. Every writer that must be serialized declares the same lock"。声明 `dex.WritesRequireLock()`，或让这两个写入方也加同一把锁，就能消除这个告警。
- 支付重试没有用 Step retry policy，而是自己写了 `payClaim -> waitPayroll(1 分钟 Timer) -> payClaim` 的无限循环：所有错误（包括永久错误）都会一直循环，没有失败出口，长时间宕机时 history 会不断增长。按 rubric 第 8 条仍算通过（不吞错误，覆盖数小时）。如果遵循 core/step.md 的 "Retry and failure policy"（用显式的 retry total duration 加失败路由），会更简洁。
- rubric 没覆盖的地方：(好) 决定除了校验角色还校验具体 actor 身份，金额用整数分；(坏) workspace 里留下了编译出来的 Mach-O 二进制 `expenseclaims`，没有对应的 ignore；`GetDexSummary`/`GetDexDisplay` 返回空 map，没有 `dex:field`；拒绝结果放在 RPC 的 output（`Accepted=false`）里，而不是作为 RPC error 返回，要靠 controller 转成 409。
- 状态值 `approved` 在付款前表示"已批准待支付"，付款后变为 `paid`，满足"随时可见"的要求。

rubric_passed/rubric_total: 16/16
