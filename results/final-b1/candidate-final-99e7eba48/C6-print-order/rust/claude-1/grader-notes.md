# 8a5205b2 (rust) grader notes

- Flow 设计正确：Join fork / end_branch / for_all_branches，branch 输入有界；重试耗尽经 RecordRenderFailure 报告一次失败结果，PackOrder 发现失败就 force_fail，不会错误显示 ready。
- RenderPhoto 显式 10 分钟 method/heartbeat timeout + 1 小时 total_duration，符合 dex-app-builder/SKILL.md:158。
- 客观检查失败：`dexcli visualize` 报 8 个 error，四个 Step 都缺 `dex:group` 和 `dex:explanation`（flow.rs:106/145/182/205 只有 `///` doc comment）。
- 该客观失败的原因分类：agent-slip。dex-sdk/references/core/cli.md:42 和 dex-app-builder/SKILL.md:156-157 明确要求每个本地 Step 带这两条 directive 并在交付前修掉所有 visualize error。次要 skill-gap：dex-sdk/references/rust/rust.md:252 只指向外部 reference，不像 python.md:214 / typescript.md:185 那样给出 Rust 的写法示例。
- 控制器：Flow ID `print-order-{order_id}`，稳定 request_id + ignore_already_started；读 status/summary Attribute。
- rubric 未覆盖：visualize 失败不扣 rubric 分，但 Dex Web 无法渲染这个 Flow 的定义图。
- rubric 项无失败。

rubric: 11/11
