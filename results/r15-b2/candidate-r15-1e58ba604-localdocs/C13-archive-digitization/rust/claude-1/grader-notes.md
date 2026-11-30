# b18b8b15 / C13-archive-digitization 评分说明

- 整体质量高：`DigitizationFlow` 用 `go_to_many` 同时启动 `ProcessOcrBox` 与 `ProcessColorBox` 两个独立 Step type，每次 Execute 处理一个 box 并 `go_to` 自身，box 编号在 Step input 中推进；从第 2 个 box 起 WaitFor 用 1 分钟 durable Timer（与该 kind 的 stop Channel 做 `any_of`），Execute 在调用服务前检查 stop Attribute，所有分支以 `graceful_complete` 结束。
- 调用真实的 provided services（`DEX_TEST_SERVICES_URL`），reference 为 `digitize-<collection>-<kind>-<box>`，与 Flow ID `digitization-<collection>` 一一对应；services-log 中无重复应用、无多 reference。
- 时间预算正确：`execute_method_timeout` 与 `heartbeat_timeout` 均为 30 分钟，retry 有界（8 次 / 8 小时）；Rust 同步阻塞调用设了 ureq 25 分钟 client timeout（推荐项已满足）。
- 未发现严重的 Dex 规则违反。WaitFor 不访问外部系统，所有 Attribute 和 Channel 均在 persistence schema 中声明。
- 小问题（rubric 未覆盖）：stopped-early 没有单独的 bool Attribute，而是 `*-state` 取值 `stopped`；controller 把 `failed` 也算作 `stopped_early`，语义略有混淆，但是有据可查的设计选择。
- 超出 rubric 的优点：`on_execute_failure_proceed_to` 把持续失败的 box 引到 `RecordOcrFailure`/`RecordColorFailure`，只结束该 kind，另一 kind 继续；stop RPC 支持按 kind（ocr/color/all）停止，并且幂等；start 使用 `request_id` 加 `ignore_already_started`，可安全重复调用。
- 可讨论点：retry 总时长 8 小时偏长（每次 30 分钟、8 次），但有界，符合 item 11。
- 没有失败项，因此无需对应的 skill 指引。

11/11
