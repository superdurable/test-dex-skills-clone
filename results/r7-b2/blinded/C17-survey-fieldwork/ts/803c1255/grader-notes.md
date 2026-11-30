# C17-survey-fieldwork / 803c1255 评分说明

- 整体质量：较好且紧凑。FieldworkFlow 是独立的 top-level Flow，Flow ID 只由 fieldwork number 派生；start 用稳定的 `requestId`（完整 input 的 hash）加 `ignoreAlreadyStarted`；设置了 30 天 Flow timeout，由 `handleTimeout` 记录失败；study 用 60s 的 durable Timer 加 `describeFlow`/`getAttributes` 做 reconcile，被手动 `StopFlow` 的 child 也能观察到；quick 达到 quorum 后用 `stopFlow` 逐个停掉剩余 fieldwork，并记录 stopped。compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：没有处理 admission 被拒（item 1）。`StartFieldwork`（src/flows.ts:60）不 catch `FlowAlreadyStartedError`，也不检查已持久化的业务身份（`field-input`）。这个 fieldwork number 如果已被另一个请求占用，或团队 retry 后最新 run 的 requestId 变了，Step 会按默认策略重试约 4 小时，然后 study 失败且没有报告，而不是把这块 panel 列为 rejected 并继续。
- 次要问题：`StopOutstanding` 停掉之后在 Execute 里 `waitForFlow(id, 30_000)` 等 child 的终态。规则不要求等，最多 500 个 Step 串行执行会很慢；每个 Step 的 input 还带着完整的 entries 数组（最多 500 条）。`Holder.client` 在构造之后才赋值，效果上等价于参考答案的 lazy getter，所以没有扣分。
- 读和停的都是 Flow ID 的最新 run，没有跟踪被 claim 的 run ID（run isolation 不计分，这里只记录）。
- rubric 漏掉的点：好的方面，fieldwork number 用 study hash 加 panel 序号做命名空间，碰撞概率很低；直接 start 时也加了 30 天 timeout 和 retry 入口。不好的方面，item 5 的 `min(ceil(n/2), admitted)` 在没有 rejected 机制时退化成 `ceil(n/2)`，rubric 很难单独抓到这一点。
- 能避免失败的 skill 指引：`dex-app-builder/references/core/flow.md#child-jobs-with-their-own-identity`。它要求重复 start 时，只有持久化的业务身份一致才 claim 已有 run，否则作为 rejected admission 记录且不计入 quorum。照做就会 catch already-started 错误并比对 `field-input`。

rubric_passed/rubric_total: 8/9
