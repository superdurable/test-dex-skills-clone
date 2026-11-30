# C13 a2c3dbc6 评分备注

- 总体质量高：`DigitizationFlow` 用 `go_to_many` 同时启动 `RecognizeBox` 和 `CorrectBox` 两条独立链，每次 Execute 处理一个 box 并 `go_to` 自己；1 分钟间隔是 WaitFor 里的 durable `Timer`；stop RPC 写 per-kind Attribute，Execute 在调服务前检查；两条链都以 `graceful_complete` 结束。
- 幂等：reference 为 `<collection>-<ocr|cc>-<box>`，Flow ID 为 `digitization-<collection>`，两者一一对应，等价于 rubric 要求的 Flow ID 派生；services-log 无重复应用、无多 reference。
- 时间预算：method timeout 46m、heartbeat timeout 47m、retry total 12h（有界），并给阻塞的 `ureq` 调用设了 45m client timeout，Rust 阻塞 I/O 的推荐项也做到了。
- 最严重的 Dex 规则问题：无。
- 小问题：`run_box` 里 `work.halt_reason` 分支是死代码（Refused 直接转到 Halt Step）；reason Attribute 经 `Kind` 间接访问，visualize 报 2 个 `unused_resource` warning。
- rubric 未覆盖的加分项：stop 可按 kind 单独停（默认 both）；Channel 唤醒让 stop 能打断暂停；4xx 拒绝和重试耗尽经 `on_execute_failure_proceed_to` 记为 stopped early，而不是让 run 失败。
- rubric 未覆盖的风险：retry 总时长 12h 偏长，服务长期故障时一个 box 会卡很久才 stop early；可接受。
- 无失败项，无需对应 skill 指引。

11/11
