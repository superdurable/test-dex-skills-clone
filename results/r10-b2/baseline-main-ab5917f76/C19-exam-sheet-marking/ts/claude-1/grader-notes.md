# C19 grader notes (run 96820368)

- 整体质量较高：`SessionFlow` 用 10 个 `TakeSheet` worker 限流。`GradingFlow` 作为顶层 Flow，由 Client 以稳定的 Flow ID（grading number）和稳定的 `requestId` 启动，靠 report ChannelMap 加 reconcile Timer 持久等待。一把 `counters` 锁同时串行化 admission RPC、取件和结束判定，`closed` 标志与 `gracefulComplete` 在同一个 commit 里写入。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：`OpenSession` 用 `counters.set(context, { ...EMPTY, accepted: unique.size })`（`session-flow.ts:130`）覆盖计数器，没有在原值上累加（参考答案在原值上加，见其 line 84）。如果 `submitSheet` 在首个 Step commit 之前就到达，它的 `accepted += 1` 会被覆盖掉。
  - 后果一：`graded + failed === accepted`（`:274`）可能在仍有一张 sheet 等待或评分时触发，会话提前进入 `closed`，waiting 计数也可能变成负数。
  - 后果二：如果启动前送来的 sheet 也在首批里，`OpenSession` 不查 `acceptedSheets` 就整批 publish（`:126-128`），这张 sheet 会重复入队、重复评分。
  - 后果三：提前关闭后，取到残留 sheet 的 worker 可能等不到 wake 消息，导致 `gracefulComplete` 一直无法完成（取决于 `anyOf` 的消费方式，未验证）。
- 这个问题不让 item 2 失败，因为 item 2 的失败条件只限于“空批次被首个 Step 直接完成”。也不让 item 5 失败，因为结束时刻的竞争本身在锁下。所以评分是 9/9，与上面的缺陷说明并不矛盾。
- 能避免这个问题的 skill 指引：`dex-app-builder/references/core/patterns.md:245`（intake 只在首个 Step 把首批入队后才打开，之前的 RPC 一律拒绝）和 `:701`（首个 Step 写入的值可能覆盖先到的 RPC）。
- rubric 漏掉的点：
  - 启动阶段 RPC 先于首个 Step 到达的情况，不在任何一条的失败条件里。
  - RPC 锁冲突重试 200 次后会抛错，返回 500，而不是“稍后再发”（`main.ts:104-108`）。
  - waiting 队列只用一个 Channel 存放最多 2,000 张，README 没有说明要调高 `limits.maxChannelMessages`（默认 1,000）。参考答案也是单 Channel，所以不扣分。
- 加分点：按 sheet ID 做幂等去重，失败的评分也会释放名额，关闭后计数仍可通过 `getAttributes` 读取。
- 9/9
