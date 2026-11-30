# C17 5464e070 评分说明

- 总体质量较高：`FieldworkFlow` 是独立的 top-level Flow，Flow ID 只由 fieldwork number 派生；study 在 Execute 中用稳定的 Request ID 启动，捕获 `FlowAlreadyStartedError` 后按 run ID 读取身份再认领；每个 branch 用 Timer 对认领的 run 做 reconcile 读；panel start 用 `fieldwork:{run_id}` 作为 reference，durable Timer 轮询；quick study 经 stop RPC 走到子 Flow 的 `StopOnPanel`，真正调用 panel stop；compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：身份冲突的 rejected admission 被记成 `failed`（`study.py:147-148`），进入 `PANEL_OUTCOMES`，计入 quick study 的 quorum，study 可能提前关闭，并停掉本该继续的 fieldwork。这违反 skill 的规则：未按业务身份认领的 run 不是本 parent 的 child，不能等待、计数或记录（第 1、5 项失败）。
- 第 6 项失败：停止行为本身正确，但 Client 通过 `bind_client` 在构造后注入（`study.py:258`、`__main__.py:189`），不是 rubric 要求的构造函数注入。参考答案用传入构造函数的 lazy provider 解决了 Registry 与 Client 的循环依赖。
- rubric 没覆盖的风险：`handle_timeout` 返回 `dead_end()` 后 Flow 不再有 timeout；panel stop 一直出错时，`RetryStop` 和 `StopOnPanel` 会无限循环，所以 30 天结束要依赖在线的 Worker 和有响应的 panel 服务（README 已说明）。子 Flow 在 panel 失败时以带 failed 结果的 graceful complete 结束，而不是 fail 掉 Flow。重开之所以可行，是因为 retry 用的是 `ALLOW_IF_NOT_RUNNING`。
- rubric 没覆盖的优点：quick study 先等剩余 branch 确认结果再出报告，在 stop 生效前自然结束的 panel 列入 ended，不会被重复计数。
- 能避免失败的 skill 指导：第 1、5 项对应 `flow.md` 的 "Child jobs with their own identity"（rejected child 要单独记录并继续，不能计数），以及 SKILL.md Must 中的 "Learn a top-level child's outcome from its run status"（a run the parent neither started nor claimed ... never waits for, counts, stops, or records it）；第 6 项对应 `application.md` 的 "constructor-injected dependencies"，以及 `flow.md` 伪代码中的 "Client injected through the Flow constructor"。

6/9
