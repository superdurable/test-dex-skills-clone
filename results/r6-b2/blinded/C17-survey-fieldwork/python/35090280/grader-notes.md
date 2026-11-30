# C17 run 35090280 评分笔记

- 总体：采用 top-level fieldwork Flow + 父 Flow RPC 写入 Channel 的 "Child jobs with their own identity" 设计，稳定 Flow ID、Request ID、30 天 timeout 和 handle_timeout 都做到了；full/quick 用同一个 `AwaitFieldwork` 循环按编号去重计数，quick 在 `CloseStudy` 里逐个 `stop_flow`。结构清楚，但有两处 Dex 规则缺口。
- 最严重的违规（item 4，连带 item 1）：子 Flow 只在 `ReportFieldwork`（app.py:91-99）上报。fieldwork 团队通过 Dex StopFlow 按编号停掉它，或 Step 在 4 小时默认重试预算后失败时，没有恢复路由，父 Flow 也没有 reconcile Timer，`Study` 也没有 timeout。full study 会永远等下去，报告也缺这个 panel。skill `core/flow.md` "Child jobs with their own identity" 明确要求：把子 Flow 的终止失败路由到上报，或保留 reconcile Timer。
- item 6：停止逻辑本身正确，但 Client 来自模块级全局 `deps`（app.py:66-71），构造后才赋值（app.py:199-201）。这违反 `core/application.md` 和 `core/patterns.md` 的规则："Inject a Client provider through the Flow constructor"。
- item 1：按 rubric，top-level 方案要求 items 3-6 成立；item 4 的缺口正是 top-level 选择带来的（SubFlow Condition 会自动观察到失败或取消），所以判 fail。item 6 的 DI 问题与此选择无关，没有算进去。
- rubric 没覆盖的问题：`dexcli visualize` 因两个 Flow 同在 app.py 报 `multiple_flows` 而失败，README 却声称 "both Flow graphs render"。README 也承认端到端流程没有跑通过。fieldwork 走自身 `stop` RPC 停止时会被记成 "failed"，标签不准。`ReportFieldwork` 的 `invoke_rpc` 没带 skill 建议的 `report:<child Flow ID>` Request ID（父 Flow 按编号去重，影响不大）。
- 好的地方：fieldwork 编号确定性、`ignore_already_started` 加 `IdReusePolicy.DISALLOW` 让重试的 Execute 安全；有 30 天 timeout handler；去重逻辑同时校验了编号和 panel。
- 可避免失败的 skill 指引：flow.md "A child that fails or times out on its own does not report…" 加上 "When a stopped child must still send its own report"（item 4）；application.md "Inject dependencies through constructors"（item 6）。

6/9
