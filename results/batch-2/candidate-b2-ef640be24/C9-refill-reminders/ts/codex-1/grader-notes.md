# e887c130 (TypeScript) grader notes

- 整体质量好，代码紧凑：Initialize 在 Execute 里解析（rubric 接受的替代设计），WaitReminder 等待 AnyOf(结束 Channel, Timer) 并显式 `hasTimerFired()`，SendReminder 持有 `ending` 锁、先查结束原因再发送。
- 第 1 项：等待与发送拆成两个 Step，按评分规则 2 视为等价设计通过。第 2 项：一个 RPC（reason 参数）+ 一个 Channel + 持久化的 `ending`，也按规则 2 视为等价设计通过；rubric 的 "two RPCs" 措辞没有预料到这种形式。
- 结束原因由 RPC 写入（state 不存在时由 Initialize 补写），所有写 state 的地方都持有 `ending` 锁，没有丢更新。
- 解析用 luxon，歧义和不存在的时刻都当作 unreadable，可辩护，不计分。
- 第 9 项失败：Step 类型 `Initialize` 是通用动词，不是领域名（schema 部分通过）。
- 第 9 项原因分类：`agent-slip`。`dex-sdk/references/typescript/typescript.md:216` 清单写明 "Each Flow and Step returns a stable, domain-named type string"，`SKILL.md:146` 也要求避免通用名。
- 同语言对比（与 cd3c617e）：两者都拆分等待与发送，第 1、2 项判分一致；差别只在命名。

8/9
