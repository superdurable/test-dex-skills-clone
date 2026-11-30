# a1e317bb / C14-ambulance-dispatch 评分说明

- 总体：业务行为正确、实现扎实。三个 provider 用一个 `Lookup` 类的三个实例（`get_step_type` 区分 Step type）加 `GoToMany` 竞速，结果发到 Channel `location-results`，由 `AwaitLocation` 取第一个并 `with_canceling_steps` 取消其余；站点用五个 `RequestCrew` 发到 Channel `crew-answers`，`CollectCrews` 拿到第二个答案时在同一个决策里取消其余并派两个 `DispatchCrew`。`services-log.jsonl` 显示落败的 lookup 和站点请求都是 `aborted_by_client`，dispatch 在 `timeout_after_apply` 后重试被去重，没有重复派车。
- 机制差异（按评分原则 2 判 pass）：first win 不是 winner 自己 `with_canceling_sibling_steps`，而是“发 Channel + 单一 consumer 取消”，多一轮决策（亚秒级）才结束落败调用；Location 由 consumer 而非 winner 写入，但只有一个写者且与取消同一 commit，保证等价。skill 的 `control-structures.md` / `python/patterns.md` First win 行推荐 winner 直接返回 `.with_canceling_sibling_steps(...)`，更简单也少一个 Step。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（25 个 error）。原因是构造后再赋值依赖（`AwaitLocation.find_stations`、`CollectCrews.dispatch/finish/to_cancel` 在 `AmbulanceDispatchFlow.__init__` 末尾赋值，flow.py:367-371）导致 `dynamic_class` / `unknown_step_target`，由此 `RequestCrew`、`CollectCrews` 被报不可达；另外没有任何 `dex:group` / `dex:explanation` 指令。按 `fdg-authoring.md` 和 Python 静态 Step 目标的指引（构造函数注入、注册实例作为 transition 目标、每个 Step 写 FDG 2.0 指令）即可避免。rubric 没有对 visualize 计分。
- rubric 未覆盖的点：三个 provider 都失败、或可用站点不足两个时 `force_fail`（prompt 未要求，合理）；`DispatchCrew` 没有失败路由，重试 1 小时后整个 run 失败；`FinishIncident` 用额外 Channel `dispatch-done` 汇合两次派车，可以接受但比单个 Step 里派两台车复杂。
- 站点来源用了提供的 `GET /stations/nearest`（符合期望）。所有调用都用 async httpx 并能被任务取消，无需额外 client timeout 备注；还另设了 200s/330s 的 httpx 超时。
- 用 Flow-wide `with_canceling_steps` 而非 sibling 取消，在单个 run 内语义相同。

rubric_passed/rubric_total: 10/10
