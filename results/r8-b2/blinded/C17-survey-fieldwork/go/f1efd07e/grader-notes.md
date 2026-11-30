# C17 f1efd07e 评分笔记

- 整体质量高：`FieldworkFlow` 是独立顶层 Flow，Flow ID 就是 fieldwork number；启动用稳定 Request ID + `IDReuseDisallow` + `IgnoreError`，对已存在的 run 比对持久化的 `FieldworkSpec` 再认领；每次启动都设 30 天 Flow timeout；结果经 report RPC -> Channel 和 6 小时 reconcile Timer（`DescribeFlow` + `GetAttributes`）持久跟踪；quick study 用 `StopFlow` 停掉剩余 fieldwork 并记录编号；报告同时是 Attribute 和完成输出。
- 最严重的 Dex 规则问题：被拒绝的 admission 记成 `PanelEnded`（`studies/study.go:132-137`），quorum 计数把它算进 `ceil(n/2)`（`study.go:213-219`），违反 skill「record a rejected admission and never wait for, count, or stop that run」。没有任何 admitted fieldwork 时，study 也要等第一个 6 小时 Timer 才关闭，不是立即关闭。
- 次要问题（rubric 未覆盖）：`app.go:39` 构造后赋值 `app.fieldwork.study = app.study`，属于构造后注入；Client 用 provider 闭包注入，可以接受。
- 次要问题：`awaitFieldwork` 在 Timer 触发的那一轮忽略同时到达的 Channel 报告，靠后续 reconcile 兜底，最坏延迟 6 小时；正确性不受影响。
- reconcile 和 stop 都针对同一 fieldwork number 的「最新 run」，没有按 run ID 隔离（rubric 不扣分，仅记录）。`HandleTimeout` 里调用外部 panel 停止和 study RPC，没有 lock，可以接受。
- rubric 没覆盖的优点：取消时 `runFieldwork` 用 `context.WithoutCancel` 调 `StopCollecting`，停止付费；report RPC 校验 fieldwork 是否属于本 study；`readTerminal` 把 not found 当作已结束。
- 避免第 5 项失败的 skill 指导：`dex-app-builder/SKILL.md` 中「Child jobs with their own identity are top-level Flows」一条和 `references/core/flow.md#child-jobs-with-their-own-identity`：rejected admission 只列出，不计入 quorum；quorum 应为 `min(ceil(n/2), admitted)`。
- 8/9
