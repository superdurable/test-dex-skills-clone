# C16 / 519afe6a 评分说明

- 总体质量高：每个 meter 一个 Flow ID（`meter/identity.go:9`），单 Channel `readings` 只由 `addConsumption` 以 `ForOne` 消费；两次服务调用都在 Execute；`checkForLeak` 用 `ForceCompleteIfChannelsEmpty` 收尾并回退到消费 Step，静默 meter 不留任何运行实例。compile 和 visualize 均 pass，无诊断。
- controller 采用 start-first（`controller/controller.go:50-79`）：`IDReuseAllowIfNotRunning` + `IgnoreError` + 每条读数的 `RequestID`，AlreadyStarted 时再调用发布 RPC，not-active/closing 时循环重新 start。这与 baseline skill 的 external-publishing drain 模式一致，保证与 rubric 写的 publish-first 等价，判 pass。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`controller/admission.go` 在进程内为每个 meter 加一把排队锁，串行化 start/publish。skill 的 Root Flow admission 明确规定"Never add a ... lock ... to serialize starts"。这把锁不持久，跨实例无效（README 自己承认），rubric item 1 也说明并发请求的顺序不要求。它不破坏正确性，但属于多余的影子串行化机制。
- 次要问题：`Done` 计数是每个 run 的，新 run 从 0 开始，可回看已关闭 run（`Progress` 用 DescribeFlow 前后比对 RunID）。重放请求可能重复计数，rubric 允许。start Request ID `start:<seq>` 只含 sequence，但按 Flow ID 匹配，所以可以接受。
- rubric 漏掉的点：没有检查 controller 侧是否加了进程内锁或串行化，这次本该扣分的点没有体现；也没有检查 `RequestID` 与 `IgnoreError` 搭配 `AllowIfNotRunning` 时，已关闭 run 的 publish 重放会触发新 run 并重新处理（这里靠 consumption 幂等兜底，正确）。
- 若遵循 skill `references/core/patterns.md#root-flow-admission` 和 `error-handling.md`"Start first"一节中禁止用锁串行化 start 的规则，就不会写 `admissionQueue`。
- rubric_passed/rubric_total: 8/8
