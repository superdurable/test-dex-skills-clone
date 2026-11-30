# C2-stock-transfer / c39544e0 评分说明

- 总体：设计正确、简洁。CheckStock 只读检查后分流 refused；四个 stage 各自一个 Step，`RetryPolicy(total_duration=1h)` 加 `on_execute_failure_proceed_to(Rollback)`；Rollback 有 1 天重试，并通过 `RollbackAbandoned` 兜底 `force_fail`。
- 回滚设计：用 `transfer-stage` Attribute 记录"正在尝试的 stage"（由上一个 Step 的 decision 一起提交），Rollback 撤销当前 stage 及之前的 stage，按逆序执行；当前 stage 可能 timeout_after_apply，撤销未应用的操作是 no-op。属于 rubric 第 5 条允许的"跟踪已完成 stage"写法。
- reference：`<transfer_id>:<stage>` 与 `<transfer_id>:reverse:<stage>`，每个操作一个，跨重试稳定。services-summary 中 applied_more_than_once 与 several_references 都为空，日志里 timeout_after_apply 之后的重试都是 duplicate。
- 状态：`transfer-status` 有 in_progress/completed/refused/failed 四个值；refused 和 failed 都 graceful_complete，靠 Attribute 区分（rubric 允许）。
- 最严重的 Dex 规则问题：没有 rubric 内的违规。客观检查 `dexcli visualize` 失败：7 个 Step 都缺 `dex:group` / `dex:explanation` 指令；`_opts(retry, failure_to)` 把失败目标当参数传，analyzer 报 `unknown_step_target`，Rollback/RollbackAbandoned 显示为 unreachable。
- rubric 没覆盖的：(1) visualize 失败不扣分，但 FDG 图不可用；(2) `STAGE_RETRY_SECONDS` 环境变量覆盖重试预算，只用于测试，但生产配置被环境变量改动有风险；(3) 加了 DETAIL Attribute 和 quantity/source==destination 的校验，属于好的补充；(4) start 用了 request_id 和 ignore_already_started 去重，好。
- 可避免的 skill 指引：`dex-app-builder/references/python/python.md`（约 214-221 行）要求每个 Step 写 `dex:group` 和 `dex:explanation`，并运行 `dexcli visualize <flow-source> --json` 后修复诊断；`references/fdg-authoring.md` 同样要求。按它们执行，并把 failure 目标直接写成字面 Step 类，就能通过 visualize。
- 结果：14/14
