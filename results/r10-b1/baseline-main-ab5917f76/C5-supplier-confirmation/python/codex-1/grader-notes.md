# 0bc5f65f / C5-supplier-confirmation 评分笔记

- 整体：编译和 `dexcli visualize` 都通过（1 个 warning）。结构清楚：一个加锁的等待 Step `AwaitOrderDecision`，用 AnyOf(wake-up Channel, Timer) 唤醒。confirm 走 `FulfilOrder`，其余走 `CloseOrder`，都 graceful complete。controller 处理了 lock conflict 重试、run 已关闭等情况，用 Attribute 读结果，质量不错。
- 最严重的 Dex 规则问题（item 4）：`record_supplier_reply`（`purchase_order.py:135,143-153`）用 Worker 的 `datetime.now(UTC)` 给回复排序。之后 commit 的回复只要时间戳更早或相等，就会拿到 `RECEIVED` 并覆盖 `REPLY`，所以窗口会接受不止一个回复。多 Worker 时钟偏差或时钟回拨时，后 commit 的 decline 能顶掉已经回过 "received" 的 confirmation。这既不是 (a) commit 顺序，也不是 (b) wait 评估时的顺序。README 要求 Worker 时钟同步，等于承认依赖了这两种定义都不允许的前提。
- 第二个问题（item 11）：cancel RPC 在 `:186` 直接写最终结果 `FINAL=CANCELLED`，等待 Step 只按它路由。这违反 "RPCs only publish; Execute decides"。在锁的保护下行为是对的，属于形态违规。
- item 12 记录：`wait_for` 用 `flow_started_at + 48h - now` 计算 Timer 时长（`:110-114`）。锚点是服务器时间，retry 时不变，只会因 Worker 与 server 的时钟偏差而移动，按结果等价通过。
- rubric 没覆盖的问题：加锁的 `AwaitOrderDecision` 有 20s 的短 retry budget，但没有 failure route，用尽后整个 Flow 失败。skill 要求 arbitration Step 配 failure route。visualize warning `lock_requirement_not_declared`（`final_decision`）应该声明 `writes_require_lock`。
- rubric 没覆盖的优点：Execute 是 SYNC，带短 retry budget 和 timeout，没有外部调用。WAKEUP 只在候选集从空变非空时发布一次。各分支都能给调用方一个如实的回执。
- 本可避免失败的 skill 指引：item 4 对应 core `patterns.md` 的 "Close a reply window with an Attribute lock"：第一个回复关闭窗口，之后的调用方都拿到 "window closed"。要排名就用 "Arbitrate by business priority" 的 locked round，tie 由 admission order 决定，不用 Worker 时钟。item 11 对应 SKILL.md "Ranked events keep their business priority rule" 的 (a)：RPC 只 publish 并改窗口 flag，由 Execute 决定并记录结果。

rubric_passed/rubric_total = 11/13
