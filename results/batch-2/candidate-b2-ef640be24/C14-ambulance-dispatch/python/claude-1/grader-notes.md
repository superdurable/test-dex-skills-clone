# a58e6215 (Python) 评分笔记

- 整体质量较高：first-win、取消信号（轮询 `is_cancellation_requested` 并 cancel asyncio task）、取消型 partial join、按 crew 稳定 reference、controller 都齐全；还额外显式 withdraw 其他站点。
- 最严重的 Dex 规则问题：`GeocodeWithProvider` 在 Execute 上声明 `LOCATION.lock()`（dispatch_app/flow.py:160），而 provider 调用就在这个 Execute 里。Attribute lock 在 hand-out 时获取、持有到方法调用结束（含 retry backoff），所以三个 lookup 被串行化：第一个拿到锁的 provider 跑完（最长 3 次重试）之后，第二个才会被派发。"三家同时查、取最先返回的"变成了"逐个查"，正是 rubric 第 1 条的失败情形。作者的动机是防"两个 provider 同一瞬间都赢"（flow.py:170 的注释），但 sibling cancel 本身就保证了这一点，不需要锁。
- rubric 没覆盖到的：DispatchCrew 用 DISPATCHED 锁做 read-modify-write，范围短，没问题；在等待 provider 期间每秒 heartbeat，作用是掩盖 provider 的静默，core/step.md:165 不鼓励这样做，但行为上是对的。
- 失败项原因分类：
  - 第 1 项：`agent-slip`。core/attribute.md:48 写明 "Do not hold a lock across a long wait"；core/step.md:136-141 写明锁在 hand-out 时获取，retry 期间一直持有。次要因素（不改变分类）：core/patterns.md:151-161 的 first-win 小节没有说明两个 sibling 几乎同时完成时 Dex 只会提交一个，所以 agent 自己加了锁。
- 遵循 core/patterns.md 的 first-win 骨架（不加锁）就能避免这个失败。

9/10
