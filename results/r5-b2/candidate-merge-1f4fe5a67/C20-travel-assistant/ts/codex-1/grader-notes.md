# 7ab5c56f (TypeScript, dex-agents 0.6.17)

- 整体质量好，几乎和 2329e26c 的做法一样：开启 compaction，`retainedMessageLimit: null`，写工具要审批并传入 `ctx.idempotencyKey`，Stop 用 `cancelTurn`，模型切换用 session settings。
- 卡片工具是 `idempotent_write`（最多 3 次，key 相同），不是单次尝试；rubric 接受复用 reference 的重试，也不是 background task，所以 item 5 和 7 判通过。
- 最严重的问题（item 2）：分页只用 `listAgentMessages`，它每页都加载全部保留的 chunk。DESIGN.md 和 README 都承认这个限制，但没有改成读 index 再读一个 chunk instance。
- rubric 没覆盖：工作区提交了 `.dex-data/` 和 `.travel-fixture/` 运行产物（`.gitignore` 没排除）；`@superdurable/dex` pin 的是 1.45.8，比 case 参考用的 1.45.16 旧。
- 失败原因：
- 2 docs-gap：`patterns.md:791` 指向的 `reference/agents/session-limits#message-retention`（0.6.x 版，origin/main 3addc9553）没有写 `listAgentMessages`/`getAgentSnapshot` 会加载全部保留的 chunk，也没有给出有界的分页读法（读 `AgentMessageIndex`，再读一个 `AgentMessageChunks` instance）。代理发现了限制，但参考页里没有解决办法。

rubric_passed/rubric_total: 9/10
