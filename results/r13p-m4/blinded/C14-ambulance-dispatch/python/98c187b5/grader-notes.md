# C14 98c187b5 评分笔记

- 整体质量高：first win（`go_to_many` 三个 `GeocodeAddress` + 胜者 `with_canceling_steps`）、失败分支 `GeocoderExhausted` 只结束本分支、五站点 + Channel `for_n(2)` 的取消式部分汇合、按 crew 稳定 reference 的 dispatch 都正确；compile 和 visualize 均通过。
- 服务调用全部走提供的服务，async httpx 调用被 await，取消能关闭连接；services-log 中 locate 和 request_crew 的 `aborted_by_client`、dispatch 的 `timeout_after_apply` 后 `duplicate` 都佐证了行为，`applied_more_than_once` 为空。
- 站点汇合用的是 rubric 允许的结果等价方案（站点 Step 发布到 `crew-offers` Channel 后 `dead_end`，`SelectCrews` 等两条并在同一 decision 取消 `RequestCrew`），而不是 Join `for_branches(round, 2)`。
- 没有明显的 Dex 规则违反。小问题：heartbeat timeout 只比调用上限多 15 秒（lookup 195s 对 180s，station 315s 对 300s），余量偏紧但满足要求。
- 所有可见状态放在一个复合 Attribute `incident-state` 中（每次 read-modify-write），当前设计里写入者是串行的，没有竞争；但可读性不如分开的 location / provider / dispatched-crews Attribute。
- rubric 未覆盖的加分点：`WatchGeocoding` 在三个提供方都失败时让 run 失败并写明原因；目录服务失败、站点失败过多、dispatch 未确认都有显式路由；Flow ID 用 incident number 的哈希并配 `request_id` 去重启动。
- rubric 未覆盖的可商榷点：`WatchGeocoding` 和 `SelectCrews` 里的 `ROSTER_FAILURES.for_n(4)` 是额外设计，题目没要求；Flow ID 经过哈希，调试时不如 `incident-<number>` 直观。
- 站点来源使用了提供的 `GET /stations/nearest`，未硬编码。
- 无失败项，无需额外的 skill 指引。

10/10
