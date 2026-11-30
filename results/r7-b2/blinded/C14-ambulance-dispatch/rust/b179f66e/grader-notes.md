# C14 b179f66e 评分笔记

- 总体：结构正确且简洁。first-win 用 `LOCATIONS` Join `for_first_branch` + `AcceptLocation` 的 `cancel_sibling_step(&Geocode)`，五站用 `for_branches(2)` + `cancel_sibling_step(&RequestCrew)`，无 reset，dispatch 用 `flow_id:station` 稳定 reference，编译与 visualize 均通过。
- 最严重的 Dex 规则问题：取消是协作式的，但 provider 与站点调用都不接收取消信号（`src/incident.rs:125-126`、`219-226` 先完成调用，事后才查 `ctx.is_cancelled()`），被取消的 lookup 继续计费、被撤回的站点请求继续占用 crew，违背"立即结束/撤回"这一核心业务要求（第 1、5 项失败）。
- 第 10 项失败：`Geocode` 和 `RequestCrew` 没有 `execute_method_timeout` / `heartbeat_timeout`；默认 1 分钟 heartbeat 会让"几分钟才回复"的 provider 和站点每次超时，`Geocode` 的 120 秒 total_duration 也与几分钟的回复时间冲突。
- 第 1 项的 Join first-win 本身是可接受的替代机制（同一来源 Step 的 sibling cancel 生效，`AcceptLocation` 单写者与 cancel 同一提交），比 reference 多一跳但保证相同；失败仅因信号未传递。
- rubric 未覆盖：README 主动说明了所有 provider 都失败时 Flow 会一直等待、真实集成需把取消传到 transport，诚实但未在代码中实现；`Branch` 这类通用类型名不够领域化；`DispatchCrew` 逐个 crew 分 Step 派遣，读改写 `DISPATCHES` 是顺序的，没有竞争。
- 可避免失败的 skill 指引：dex-sdk 中"取消是协作式的，把 `is_cancelled` 传给外部调用并给外部调用设自己的超时"（`StepOptions::execute_method_timeout` 文档同样写明），以及"healthy work 可能静默超过一分钟时调高 heartbeat_timeout"。

7/10
