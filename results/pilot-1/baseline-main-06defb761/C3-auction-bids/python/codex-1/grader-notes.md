# 66ae16c5 grader notes

- 总体：设计极简，整个 lot 只有一个 `auction-state` Attribute（status、note、ending、total、最近 2,000 条 bids）。所有写操作都在持 `STATE` 锁的 RPC 里完成。
- 30 天计时的做法：每次出价都 cancel 旧的 `Inactivity` Step，再启动一个新的。这是有效的 Dex 机制，没有比较墙钟，所以 item 6 通过。
- 最严重的 Dex 规则违反：bid RPC 持锁对状态做 read-modify-write（item 2）。并发出价会收到 `RpcLockConflictError`，只能靠 controller 无限重试（controller.py:44-56）。这违反"有效出价不能因并发被拒"，吞吐也被锁串行化。
- 存储与读取：每次出价都重写包含 2,000 条出价的整个状态值（item 7 失败）。每读一页也要加载整个值（item 9 失败）。
- rubric 没覆盖的点：
  - `_mutate` 遇到锁冲突时无上限重试，违反 skill 的 bounded retry 要求。
  - `pyproject.toml` 固定的是 `dex-python-sdk==1.45.4`，不是当前发布版。
  - 好的一面：金额用整数 cents；README 如实说明了吞吐上的取舍。
- 哪条 skill 指导能避免：
  - item 2：`dex-sdk/references/core/patterns.md` 的 Inbound event loop，特别是 "Why not write the transcript from the RPC"；以及 `core/attribute.md` 的 "Locks do not queue"。
  - item 7、item 9：`core/patterns.md:650` 的 "A single Attribute that grows rewrites its whole value"、Sequentially chunked AttributeMap，以及 `core/data-handling.md` 里关于 ever-growing array 的说明。

13/16
