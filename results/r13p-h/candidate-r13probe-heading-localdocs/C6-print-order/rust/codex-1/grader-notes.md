# 72afb2e5 / C6-print-order 评分说明

- 总体质量高：`DispatchPhotos` 用 Join `fork` 为每张照片开一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等待并以 `branch_results` 组装 packing summary 后 `graceful_complete`；失败分支经 `on_execute_failure_proceed_to(ReportRenderFailure)` 也以 `end_branch` 汇报一次，订单整体 `force_fail` 并写 `ORDER_STATE Failed`。调用真实提供的 render 服务（`src/render.rs`），没有自写替身。
- 时间预算正确：method timeout 与 heartbeat timeout 都是 5m30s，覆盖 5 分钟的静默调用；retry total_duration 1h；Rust 阻塞 I/O 设了 `timeout_global` 客户端超时（推荐项已具备）。
- 最严重的 Dex 规则问题（第 10 项失败）：`src/flow.rs:174` 在 Execute 里用 `SystemTime::now()` 计算一小时截止时间（Worker 本地时钟），`RenderPhoto` 再用另一台 Worker 的 `SystemTime::now()` 比较（:226-233），并把调用超时缩短为剩余时间（:244）。这会在预算末尾截断正在运行的渲染并记为失败，也随 Worker 时钟漂移而移动截止时间。retry policy 的 total_duration 加失败路由本已满足要求，这个守卫是多余且有害的。
- 次要：`deadline` 被复制进每个分支输入，属冗余数据；若要守卫，应锚定 Context 的 Flow 开始时间或 first-attempt time。
- controller：Flow ID 用 sha256(order number) 派生，`IdReusePolicy::Disallow`，状态读取同时用 Attribute 与 `describe_flow`，并处理了 close 竞争，质量好。
- services log：`applied_more_than_once` 的 `COMMON` 键来自 agent 自测订单里重复的 photo ID（README 明确按位置区分），不是重试导致的重复渲染；RETRY 照片的 503 重试没有重渲染同订单其他照片。
- rubric 遗漏：未评估订单输入校验（1..=200、非空字段）与失败时的订单结局，本方案在这两点做得好；Worker 设 201 slots 以容纳最大订单也是 rubric 未覆盖的加分点。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md:335`（retry total duration 由 Dex 在失败后检查，且从不中止运行中的 attempt）与 `:239`（Context 提供 Flow start time 与 first-attempt time，时钟读数每次重试都会变）。遵循它们只用 retry policy 加失败路由即可。

10/11
