# C17 run 71448b11 评分笔记

- 总体：设计主干正确。`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number；study 在 Execute 中用稳定 Request ID 启动，`FlowAlreadyStartedError` 时按持久化的 `panel-id`/`questionnaire` 判断能否认领；30 天 Flow timeout + timeout handler 停 panel；用 reconcile Timer 通过 Client 读子 Flow 终态，覆盖团队手动 stop。panel 调用都在 Execute 中，WaitFor 只返回 Wait。
- 最严重的 Dex 规则问题：Client 通过模块级可变全局 `study.CLIENT.client` 在构造后注入（`study.py:68-72`、`app.py:33`），违反 skill 的 constructor-injection 规则（`core/flow.md`、`application.md`），item 6 因此不通过。
- 业务缺陷：rejected admission 被放进 `report.ended`，quick study 的 quorum `len(ended) >= ceil(n/2)` 把它算进去（`study.py:146`），README 也写了 "counts as ended"；item 5 不通过。
- rubric 没覆盖的问题（坏）：`dexcli visualize` 失败，所有 Step 都缺 `dex:group` 和 `dex:explanation`（FDG 2.0）；`CloseQuickStudy` 在一个 Execute 内对每个子 Flow 阻塞 `wait_for_flow` 30 秒 x 最多 11 次且不 heartbeat，panel 多时可能超过 10 分钟的 execute timeout 而反复重试；quick 的 stop 路径作者自述未端到端验证。
- rubric 没覆盖的问题（坏）：`StartStudyFieldwork` 在一个 Step 中并行启动最多 500 个子 Flow，单个失败会让整个 Step 重试（靠 Request ID 幂等，结果正确但粒度粗）；fieldwork number `FW-<study>-<panel>` 没有长度前缀，碰撞只能靠认领检查兜底变成 rejected。
- rubric 没覆盖的问题（好）：panel start reference 用 `<flow_id>:<run_id>`，重开会重新启动 panel fieldwork；子 Flow 的 stop RPC 走自己的 Step 并调用 panel stop；timeout handler 也停 panel，避免继续付费。
- 可避免失败的 skill 指引：item 5 对应 `core/flow.md:98` 的 "对 rejected child 应用业务策略（记录后继续）"，quorum 只应统计已认领子 Flow 的终态（skill 没有明写 min(ceil(n/2), admitted)，这是 rubric 的推论）；item 6 对应 `core/patterns/control-structures.md:239` 与 `core/flow.md:91` 的 "通过 Flow 构造函数注入 Client provider"；visualize 失败对应 `fdg-authoring.md` 和 `product-route.md:73` 的 `dex:group`/`dex:explanation` 要求。

rubric_passed/rubric_total: 7/9
