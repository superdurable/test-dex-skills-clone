# c2a56866 / C12-climbing-gym-members 评分说明

- 总体：Go 代码质量高，能 compile 和 visualize。lifecycle 设计正确：一个 gym 对应一个 `GymFlow`，由 Step 打开、Channel 关闭，用 RPC 读写，没有 Flow timeout。Card canonicalization、幂等的 operation ID、稳定的 cursor 分页都做得不错。
- 最严重的 Dex 规则问题：全部会员数据和 check-in 都放在 Worker 本地的嵌入式 Pebble 里（`gym/store.go`），README 写明它是 "sole owner of the records"，Dex 只管 lifecycle。理由是 64 MiB 的 active state 上限，但 rubric 明确说不按容量问题加分或扣分。
- 由此带来的问题：并发控制靠进程内的 `sync.Mutex`（store.go:24-56），不是 Dex 的 Attribute lock。正确性依赖单个 Worker，数据持久性也依赖单台机器的磁盘。gym 关闭后，记录仍留在 Run 之外的磁盘上。
- 扣分的项：1（外部数据库是 source of truth）、2（没有 hash partition 或按会员划分的 AttributeMap）、4（进程内锁，不是 Dex lock）、5（没有固定的 partition count）。
- 按 rubric 的 acceptable alternatives（log 可以放在外部存储），check-in log 的 6 和 7 按行为判为通过。8 的 load options 因为设计里没有 AttributeMap 而不适用，前面已经扣过分，不重复扣。
- rubric 没覆盖到的好处：check-in 的时间由 Worker 统一给 UTC，并做了时钟回拨保护；用 `ExpectedRevision` 做乐观并发，同一会员的并发编辑会拿到明确的 "try again"；open 和 close 都用 RequestID 去重。
- rubric 没覆盖到的坏处：RPC handler 直接写外部数据库；`RecordCheckIn` 要求会员已注册（rubric 允许）。会员记录在 gym 关闭后保留在磁盘上，与 "never exist outside a gym" 的要求有张力。
- 能避免这些失败的 skill 指引：`dex-app-builder/references/backend-implementation.md`（"Do not add an external database ... First evaluate partitioning, chunking, exact loads"），`references/core/data-handling.md`（用固定 partition 的 AttributeMap 存可单独加载的记录），以及 `core/patterns/flow-shapes-and-state.md` 里的 sequentially chunked AttributeMap 和 hash partition 模式。

5/9
