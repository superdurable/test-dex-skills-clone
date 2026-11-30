整体质量较好。好的地方：
- Flow ID 的分隔符 `~` 被字符集排除。
- RPC 带 revision 锁；controller 用有界重试处理锁冲突，之后提示 try again。
- 用水位等待刷新屏幕，并设置了失败路由。
- 每个字段逐列投影。
最严重的 Dex 规则问题：key-card Step 没有设置 `heartbeatTimeoutMs`（room-flow.ts:52-58）。默认的 heartbeat timeout 很短，会让健康的、持续几分钟的静默调用失败。它也没有设置 `totalDurationMs`。
次要问题（不计分）：
- controller 把初始状态硬编码为 `clean_vacant`（room-app.ts:117），这是调用方替业务定的规则，违反 "The Flow owns decisions and status"（core/client.md:12）。
- 注册信息里没有 status，也没有 last cleaned。
rubric 漏掉的点：第 4 项。六份解答都在 start 时用初始 Attribute 保存记录，第一个 Step 做 key-card，controller 不等待它。保证与 rubric 要求的相同，所以判为通过；rubric 的失败条款需要改写。
失败项 5 的原因归为 skill-gap。规则只写在 dex-sdk/references/core/step.md:165。dex-sdk/references/typescript/primitives.md:160-200 的 StepOptions 示例只有 `executeMethodTimeoutMs` 和 `maximumAttempts`，也没有提醒默认的 heartbeat timeout 很短；agent 正是照这个形状写的。
9/10
