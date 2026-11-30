整体质量：结构接近参考设计，10 个 `TakeSheet` worker、`COUNTERS` 锁、`force_complete_if_channels_empty` 结束规则、两个 waiting Channel 拆分 2,000 上限、`ScoreSheet` 75 分钟 timeout 都正确；grading 用顶层 `SheetGradingFlow` 经 Client 启动并轮询，属于 rubric 允许的设计。
最严重的 Dex 规则问题：grading number（即子 Flow ID）错误。`FinishSheet` 回到 `TakeSheet` 时传 `""`（`marking/flows.py:247-249`），之后 `GradeSheet` 拼出 `grading--<sheet>`（`flows.py:222`）；services-log 中 26 次调用有 16 次是 `grading--SHn`。后果：`ADMITTED` 和 README 记录的 `grading-<session>-<sheet>` 对不上真实 job；不同 session 的同名 sheet 共用 Flow ID 和 Request ID `start-grading--X`，又没有 identity check，会认领别的 session 的 run，把未评分的 sheet 计为 graded。
第二个失败：controller 允许空 first batch（`controller.py:47-59`），`OpenSession` 直接 `force_complete`（`flows.py:180-181`），正是 rubric item 2 的 fail 条件。
其他问题（rubric 未覆盖）：
- `SERVICES.client` 是 post-construction 赋值的全局可变依赖（`app.py:32`），违反 skill 中 "Client injected through the Flow constructor"。
- `OpenSession` 不锁 `COUNTERS`；第一个 Step 之前到达的 send 读到未设置的 `COUNTERS`，RPC 抛异常，station 得到未处理的错误，而不是被拒绝或被接受。
- `GradeSheet` 每 30 秒 long poll 一次，再 `go_to` 自己；一小时的 grading 会产生约 120 个 Step execution，每次都重发 `start_flow`。skill 的 child-jobs pattern 建议用 report RPC 加 reconcile Timer。
- `dexcli visualize` 失败：5 个 Step 缺少 `dex:group` 和 `dex:explanation`。
正面（rubric 未覆盖）：按 sheet_id 去重的 `ADMITTED` AttributeMap，RPC lock conflict 回复 "send again later"，failed grading 单独计数且不阻塞结束。
可避免失败的 skill 指引：`references/core/flow.md#child-jobs-with-their-own-identity` 要求稳定的 Flow ID 和 Request ID；当业务号与 Flow ID 的映射不能保证唯一时要做 identity check（item 1）。`patterns/parallel.md#short-lived-parent` 的做法是拒绝空 batch，或者让第一个 Step 也用 `ForceCompleteIfChannelsEmpty`（item 2）。
8/10
