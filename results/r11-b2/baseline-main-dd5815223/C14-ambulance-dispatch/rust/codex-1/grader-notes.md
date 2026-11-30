# C14 ambulance dispatch / 985b2d23 评分说明

- 整体质量较高：编译和 visualize 都通过；first-win 用 `GoToMany` 起三个 `Geocode` Step，带有限重试和 `on_execute_failure_proceed_to(GeocoderExhausted)`；派车 reference 由 Flow ID + crew ID 推导，稳定；controller 用 request_id 实现幂等启动，并读取 Attributes。
- 最严重的 Dex 规则问题：两处并行分支汇合都用普通 Channel（`LOCATIONS`、`ROSTER_REPLIES`）手写 join，没有用 `Join` + `end_branch`。skill `core/channel.md` 写明“To join parallel branches, use a Join”，所以第 4 项不通过。单轮场景下行为等价，但违反了规则。
- 第 1 项算通过：取消由收集结果的 `SelectLocation` 在下一个 decision 发出，而不是由赢家自己发出。赢家按提交顺序确定，失败者随后被取消，保证等价。代价是失败者会多计费一个调度周期，这一点记在这里。
- 第 3、5、6 项通过：位置写入和 sibling cancel 在同一次提交里；`for_n(2)` 之后在同一 decision 里取消其余 `RequestCrew`；没有 reset，也没有等剩余回复。
- 超时：两类外部调用都是 300s execute timeout、310s heartbeat timeout，覆盖“几分钟”；Rust 阻塞 fake 循环检查 `context.is_cancelled()`，没有单独的 client timeout（建议加，不计分）。
- rubric 没覆盖的好处：`WithdrawUnselected` 会撤回所有未选中的站点请求（包括晚到的），`CloseGeocoders` 显式关闭失败者的请求；三家都失败时 `force_fail`。
- rubric 没覆盖的不足：请求的“open”副作用放在父 Step（`StartGeocoders`、`RequestNearestStations`）里，和调用本身分开了；`RequestCrew` 没有失败路由，重试耗尽会让整个 run 失败（题目说站点不会拒绝，影响小）。
- 按 skill 怎么避免：遵守 `core/channel.md` 和 `core/patterns.md#partial-join-and-reset`（fork 一个 Join，`for_branches(&round, 2)` + `cancel_sibling_step`），以及 `rust/primitives.md` 中“First win | winner returns .cancel_sibling_step(&Same)”。
- rubric_passed/rubric_total: 9/10
