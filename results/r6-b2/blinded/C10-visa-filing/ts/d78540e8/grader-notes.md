# C10-visa-filing / d78540e8 评分笔记

- 整体质量：结构清晰，编译与 `dexcli visualize` 均通过；提交幂等 + 5 次重试 + `ExecuteFailure` 恢复、单 Execute 轮询 + heartbeat checkpoint、3 天 watchdog Timer（加锁并只在 `checking` 时记 overdue）、14 天 Flow timeout handler、pickup RPC + Channel 都基本正确。
- 最严重的 Dex 规则违反：`PollSecurityCheck`（src/visa.ts:51）在 Execute 内用注入的 `Client` 调用本 Flow 自己的 RPC `recordCheckStatus` 来提交状态，违反 `dex-app-builder/references/core/client.md`「Step 内通过 Context 读写，绝不用 Client；Client 只用于操作另一个顶层 Flow」。RPC 锁不排队，与 watchdog 或 handler 抢 `state` 锁时会被拒并消耗轮询 Step 的重试次数。
- 同时违反构造注入规则：`runtime` 可变容器在构造后才写入 `client` 和 `flow`（src/application.ts:7-14），属于 post-construction wiring。
- rubric 未覆盖的问题：轮询 Step 只有 5 次重试且没有 `ExecuteFailure` 路由（src/visa.ts:45），多日轮询中 5 次瞬时错误或锁冲突就会让 Step 失败、Flow 没有业务状态；patterns.md Polling 要求配 failure route（RecordJobWaitFailure）。
- rubric 未覆盖：timeout handler 不检查 case number 无条件 withdraw（实际几乎不可达）；overdue 之后轮询继续并可能把状态改回 `awaiting pickup`，属于可辩护的业务选择。
- 优点：Stream 只在变化时写，状态先提交 Attribute 再写 Stream；通知都有稳定 key；README 说明了 Stream 是 best effort。
- 避免失败的 skill 指引：遵循 patterns.md Polling 的「Commit locked results in a short following Step」以及 client.md 的 Client 边界规则，就会改为短的 `RecordCheckStatus` Step 提交每次变化，再回到轮询（参考答案的形状）。

10/11
