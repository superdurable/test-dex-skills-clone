# 1dd610cc C3-auction-bids 评分说明

- 整体质量：较高。设计没有走参考答案的 Channel + 单写者 Step 路线，而是用 `auctionState` 锁做 RPC 内直接写入：每个 bid 在一次提交里分配 sequence、写 `bids` AttributeMap、删除第 2,001 旧条目、延长 deadline。Controller 对 `RpcLockConflictError` 无限重试，并复用同一个 requestId，所以并发不会拒绝合法 bid，也不会重复入账。seller close 与 bid 共用一把锁，取消等待 Step 后由 `FinishAuction` 完成。
- 客观检查：compile pass。harness 记录 visualize 为 `error`（没有 visualizeFiles，像是 harness 自身问题）；我在 scratchpad 副本里对 `src/auction.ts` 重新运行 `dexcli visualize --schema-version 2.0`，结果 valid、无 diagnostics，因此记为 pass。
- 最严重的 Dex 规则问题（item 6）：不活跃结束不是由 Timer 触发决定的。`AwaitInactivity.execute` 用 `effectiveEnd(state, Date.now())` 做时钟比较，从不读 `hasTimerFired`。Timer 时长取存储的 deadline 减 `Date.now()`。另外，deadline 来自三个时钟：初始 deadline 用 controller 时钟（controller.ts:52），bid 后的 deadline 用 Worker 时钟（auction.ts:165），状态读取又用 controller 时钟判定 unsold（controller.ts:82）。
- rubric 没覆盖到的不足：deadline 一过、Timer 还没触发、run 也还没提交结束时，`getStatus` 就已经显示 ended/unsold。如果 controller 时钟快于 Worker，可能出现状态显示 unsold、随后 bid 又被接受的情况（item 10 我按时钟偏差的边界情况判了 pass）。另外，Worker 时钟落后时，Execute 会以极短的 Timer 反复回到 `AwaitInactivity`。
- rubric 没覆盖到的优点：bidder 限长 4 KiB，保证保留窗口的大小有界。start、bid、close 都支持调用方给出的 requestId。读取路径只读需要的 50 个 instance。保留窗口按 sequence 精确删除。运行结束后仍可通过已提交的 Attributes 读取。作者自测覆盖了 140 个并发 bid、2,061 个 bid 保留 2,000 个，以及 seller close 竞争。
- rubric 偏严之处：skill（dex-app-builder SKILL.md:173）允许业务逻辑把应用存入 Attribute 的 deadline 与时钟比较，用于准入判断。所以 RPC 里按 deadline 拒绝 bid 本身合理；问题在于结束判定也用时钟比较，没有用 Timer 是否触发。
- 本设计不用 bid Channel，所以不存在 Channel 满（`limits.maxChannelMessages`）的问题；`bidActivity` 最多只有一条信号。
- 能避免 item 6 失败的 skill 指引：SKILL.md:173 和 references/typescript/primitives.md:148 都说明，Execute 用 `context.hasTimerFired()` 判断 `anyOf` 里哪个 Condition 胜出，每次回到等待 Step 都注册新的 30 天 Timer（inactiveness tracker 模式）。按这条做，unsold 结束就由 Timer 触发决定，不需要比较跨进程的时钟。

rubric_passed/rubric_total: 15/16
