# 496a09c2 / C3-auction-bids 评分笔记

- 整体：TypeScript 实现，结构简洁。单个 Step `CollectBids` 加单个 Channel `lot-commands`（bid 和 end 共用），出价 RPC 先校验再 publish、不加锁，seq 来自 `bid-total`，按 50 条分块存进 `bid-chunks`，并按 2,000 条的窗口删除旧块；controller 用 Client 读分页和状态。typecheck 通过。
- objective：job.json 中 visualize 为 `error`（harness 没找到 TypeScript compiler）。我在 scratchpad 副本里用 typescript 5.9.3 重跑，得到真实结果 fail：`dynamic_wait_condition`（`src/auction-lot-flow.ts:99,101`，Wait 条件先存进局部变量 `batch` 再传入）。
- 最严重的 Dex 规则问题：拍卖结束（卖家结束或 30 天流拍）后 run 不关闭。`CollectBids` 只把 `lot-state` 设为 ended，然后永远等在 `Wait.until(batch)` 上，没有收尾 Step，也没有 `forceCompleteIfChannelsEmpty`（item 4 fail）。注释说"保持打开是为了能继续读出价"，这个理由不成立：run 关闭后仍能读 Attribute。
- 计时器：每轮都新建 Timer，30 天会被重置，这部分正确。但 `:108` 靠"`results` 为空"推断 Timer 赢了，没有用 `context.hasTimerFired()`，违反 skill `polling-and-timers.md:239` 的"never infers the winner from an empty result"（item 6 fail）。
- 分块读写：`executeLoadAttributeMaps: [bidChunks]` 每次执行都加载整张 map（约 41 块，2,000 多条出价），`getAllInstanceKeys` 也依赖整表加载；应改用 `executeLoadAttributeMapInstances` 只加载当前块，并用 `oldest-seq` 算出要删的那一块（item 7 fail）。
- rubric 漏掉的（好的方面）：单 Channel 的 FIFO 天然保证"end 之前的出价先记录"，结束后到达的出价仍会追加，所以 item 5 按等价机制判 pass。controller 对暂时性错误用同一个 requestId 重试，保证不重复。
- rubric 漏掉的（坏的方面）：分页读取分两次调用 `getAttributes`，两次之间旧块可能被删，这一页会少几条；`Date.now()` 写在 Execute 里，用作 `endedAtMs`；`commands` Channel 有 1,000 条 pending 上限，满了以后出价要靠 controller 重试。
- 能避免这些失败的 skill 指引：Idle Timer with Resolution / Inbound event loop（`typescript/patterns.md:22`：`hasTimerFired`，收尾 Step 用 `forceCompleteIfChannelsEmpty` 回退到等待 Step）；`typescript/primitives.md:250-262`（按实例加载 map；`getAllInstanceKeys` 需要整表加载）。visualize 的错误按 FDG 规则把条件直接写在 `Wait.anyOf(...)` 里即可避免。

13/16
