# dfb49cf1 / C5-supplier-confirmation 评分说明
- 总体：编译和 `dexcli visualize` 都通过。方案选了定义 (a)：三个 RPC 和 `AwaitSupplierAnswer.execute` 共用 `outcomeAttribute.lock()`，第一个提交的回答胜出，README 写明了 "same moment" 按提交顺序理解。fulfilment 放在 Step 的 Execute 里，用 `flowId` 作为稳定 key，还有失败路由。controller 用 `skipTimer` 测截止分支，没有缩短业务期限。整体质量中上。
- 最严重的 Dex 规则问题：`admit()`（`purchase-order-flow.ts:188-196`）让 confirm、decline、cancel 三个 RPC 直接写入最终 `Outcome`（status、source、note），等待 Step 的 Execute 只是照着走，所以由 RPC 决定了结果。`outcomeAttribute` 既是 reply window 又是最终结果。另外 note 只存在 Attribute 里，没有发布到 Channel。item 1 和 item 11 因此不通过。
- item 2：Execute 不调用 `hasTimerFired()`，而是用 "Attribute 为空" 推断 48 小时已到。在共享锁下（publish 和 set 同一次提交，Channel 是唯一的非 Timer Condition），这和检查 Timer 在行为上等价。但它正是 rubric 和 skill 明确禁止的推断方式，按从严原则判不通过。
- rubric 没覆盖的问题：
  - 加锁的 `AwaitSupplierAnswer` 没有设置明确的短 `executeRetry` 预算（总时长、次数、单次超时），违反 reply-window 规则。
  - controller 遇到 `RpcLockConflictError` 不做有界重试，直接抛出。
  - 回答 RPC 没有 `requestId`，调用方重试时结果不幂等。
- rubric 没覆盖的优点：区分了结果来源（supplier、buyer、deadline）；Flow 已关闭时，晚到的回答会返回已有的结果。
- 对应的 skill 规则：
  - SKILL.md 的 "Ranked events keep their business priority rule" 写明 "The reply RPC publishes the reply and changes only the window flag ... the waiting Step's Execute decides the outcome and records it"。照做可以避免 item 1 和 item 11 的失败。
  - `references/core/patterns.md` 的 "Close a reply window with an Attribute lock" 骨架要求 RPC 只发布回复并关闭窗口；Execute 先判断哪个 Condition 胜出，Timer 胜出时再检查 size；同时要求短的重试预算，以及调用方对锁冲突做有界重试。
  - SKILL.md 的 "Deadlines race in one waiting Step" 要求 "never infer 'deadline passed' from 'no Channel result'"。照做可以避免 item 2 的失败。

rubric_passed/rubric_total: 10/13
