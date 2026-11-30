# 006bb436 / C3-auction-bids 评分说明

- 总体：编译和 `dexcli visualize` 都通过。分块 AttributeMap、2,000 条保留（删掉超窗的整块）、只读分页 RPC、controller 的 start/bid/end/read 都正确，测试和 README 也完整。
- 最严重的 Dex 规则问题：`placeBid` 带 `ADMISSION.lock()`，还对 admission 做 read-modify-write（计数和截止时间）（`src/flow.rs:178,194-205`）。并发出价会遇到 `RpcLockConflict`，controller 只能无上限地重试（`src/controller.rs:145-168`，skill 要求有上限的 backoff）。这违背 inbound event loop 规则："RPC 只校验和 publish，不写 Step 读或锁的 Attribute（比如计数器）"。
- 第二个问题：30 天无出价用的是存下来的 `deadline_ms` 和 `now_ms()` 比较。Timer 只按剩余时间算，`ExpireAuction` 和 `status()` 都看墙钟（`src/flow.rs:125,310-318,380`）。rubric 第 6 条明确判它不合格。正确做法是 Idle Timer 模式：每次 loop back 注册新的 Timer(30d)，`HasTimerFired` 就判为流拍。
- rubric 没覆盖、但应该指出的：单个 Channel 加结束标记确实能保证"结束前接受的出价都算数"（第 5 条按替代机制给了通过）。但这个保证依赖 RPC 锁把出价和结束串行化，所以和第 2 条的缺陷是绑在一起的。`status()` 用调用方的时钟推断"已流拍"，Flow 还没结束就可能显示 ended。
- 做得好、rubric 没考的：bid 和 close 用 request ID 去重；分页先等 `recordedBids` 追上 cursor 再读，避免读到不完整的页。
- 避免失败的 skill 指引：`dex-app-builder/references/core/patterns.md` 的 Idle Timer with Resolution 规则（约 556 和 670 行："Why not write the transcript from the RPC"，以及 RPC 只 publish）；SKILL.md 252 行的 Idle Timer（AnyOf(Timer, activity Channel)，有活动就 loop back 拿新 Timer）；`core/rpc.md:38`（锁冲突不排队，要有上限地重试）。
- 结果：14/16
