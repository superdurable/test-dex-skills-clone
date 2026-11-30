# 3fd70f8c 评分笔记（C14-ambulance-dispatch, Python）

- 整体质量高：调用了提供的四类服务，没有写 fake；async Step + httpx，Dex 取消协程时连接关闭，`services-log.jsonl` 中落选的 lookup 和 crew request 都是 `aborted_by_client`；dispatch reference 稳定，超时后重试的请求被记为 `duplicate`。
- 设计偏离 skill 推荐的形态：first win 没有让胜者返回 `with_canceling_sibling_steps`，而是 lookup 往 Channel `located-addresses` 发布后由 `SelectLocation` 收集再取消；五站请求也没用 Join `fork`/`for_branches`，而是 Channel `crew-offers` + `SelectCrews`。功能上等价（取消在 Dex 中持久化，只多一个决策 hop），按评分规则 2 计 pass。
- 没有发现严重的 Dex 规则违反：WaitFor 只等 Channel，schema 齐全，heartbeat/method timeout 覆盖 3 分钟和 5 分钟的调用，station retry 有界。
- rubric 没覆盖的问题：`SelectCrews` 用 `any_of(OFFERS.for_n(2), ROSTER_FAILURES.for_n(4))`，只有 1 个 offer、4 个失败时 `orders[1]` 会 IndexError，这个 Step 会按默认策略重试到放弃（rostering 不会拒绝，属于没有评分的边缘情况）。
- rubric 没覆盖的问题：run 3 中第三个站在取消提交前已经 `applied`，那个 crew 没被释放（属于明确不评分的情况）。
- rubric 没覆盖的优点：dispatch 每个 crew 一个 Step，带失败路由和 `OUTCOMES` 回执；controller 用 request_id 区分同一事件号配不同地址的情况；站点来自 `/stations/nearest`，不是硬编码。
- Flow ID 是 `incident-<sha256(incident_number)>`，不能直接读出事件号，但它是确定性的，可以接受。
- 应遵循的 skill 指引：`references/python/patterns.md` 的 First win 行（胜者 `with_canceling_sibling_steps`）和 Partial join and reset（`Join.fork` + `for_branches(round, 2)`）可以省掉两个收集 Step，并直接表达 round 语义。

10/10
