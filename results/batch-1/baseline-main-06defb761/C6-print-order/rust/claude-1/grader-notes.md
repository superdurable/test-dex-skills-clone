# 0df0cc1f grader notes

- 总体：设计正确，Join fork + end_branch + for_all_branches，每张照片独立重试一小时，失败路由（on_execute_failure_proceed_to RecordRenderFailure）也报告一次结果，状态和 packing summary 用 Attribute，controller 幂等启动。
- 最严重的问题不在 rubric 内：`dexcli visualize` 失败。四个 Step 都缺 `dex:group` / `dex:explanation` 指令；flow.rs:95、102 用 `&RenderPhoto::default()`、`&PackOrder::default()` 作为 decision 目标，触发 `dynamic_step_target`（应引用静态实例，如 `&RenderPhoto` 单元结构体）。
- 次要：RenderPhoto 的 retry window 在 `Default` 里读环境变量 `RENDER_RETRY_SECONDS`（flow.rs:116），不同 Worker 环境下重试策略可能不一致；不影响分支和结果，所以第 10 项仍通过。
- 次要：重试耗尽时整单 force_fail（状态 render-failed），这是对 prompt 未定义行为的合理假设。
- rubric 漏掉的：FDG 可视化（group/explanation、静态 Step 目标）没有计分项。
- 避免可视化失败的 skill 指引：`dex-app-builder/references/fdg-authoring.md` 的 "Step groups and explanations"（每个 Step 恰好一个 group 和 explanation）。
- 11/11
