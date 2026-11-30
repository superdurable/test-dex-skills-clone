# 21c9273d grader notes

- 总体：能跑通的简化设计，但没有采用 inbound event loop。bid RPC 持有 `STATUS` 锁并直接改写 `BIDS` Attribute，seller close 也走同一把锁；controller 靠重试 `RpcLockConflictError` 掩盖冲突。
- 最严重的 Dex 规则违反：写历史的 RPC 持锁做 read-modify-write（item 2）。高并发出价时会被锁冲突拒绝，直接违反"有效出价不能因为别人同时出价被拒"。
- 30 天无人出价：在 `AwaitActivity.execute` 里用 `DEADLINE - now()` 比较墙钟，然后按剩余秒数重设 Timer（item 6 失败）。正确做法是每次循环回同一个 Step，注册新的 Timer。
- 存储：单个 Attribute 保存 2,000 条滚动窗口，每次出价都重写整个值（item 7 失败）；读一页也要加载整个窗口（item 9 失败）。
- rubric 没覆盖的点：`FinishAuction` 只能由 RPC 的 `next_steps` 到达，`dexcli visualize` 报 `unreachable_step` 警告；`get_dex_summary` / `get_dex_display` 两个返回空 dict 的 RPC 没有用处。
- rubric 没覆盖的点（好）：金额用整数 cents，避免浮点舍入；README 说明了 request ID 幂等的要求。
- 哪条 skill 指导能避免：
  - item 2：`dex-sdk/references/core/patterns.md` 的 Inbound event loop，特别是 "Why not write the transcript from the RPC"；以及 `python/patterns.md` 里 RPC 只做 validate + publish 的示例。
  - item 6：`core/patterns.md` 的 Inactivity tracker，即 "a fresh Timer after each activity"。
  - item 7、item 9：`core/patterns.md` 的 "A single Attribute that grows rewrites its whole value"、Sequentially chunked AttributeMap，以及 `core/self-check.md` 的 "Growing collections use bounded AttributeMap layouts"。

12/16
