# 41c6db1b / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow（`meter_flow_id`），单个 `HandleReading` 用 `for_one` 消费 `readings` Channel，处理后 `force_complete_if_channels_empty` 回到自身，空闲时不留任何运行；compile 与 visualize 都通过且无诊断。
- controller 采用 start-first：`start_flow`（`ALLOW_IF_NOT_RUNNING` + reading 派生的 `request_id` + `ignore_already_started`），`FlowAlreadyStartedError` 时 `invoke_rpc`（带 `request_id`），`FlowNotActiveOrNotFoundError`/`FlowClosingError` 时重试 start。与 rubric 写的 RPC-first 顺序不同，但与 skill 的 external-publishing 示例一致，保证相同（不丢、不重复副作用、无竞态），判为通过。
- 未发现严重 Dex 规则违规。
- rubric 没覆盖的不足：start-first 让一个 burst 的每条 reading 都先打一次必然失败的 start，服务端负载高于 RPC-first；Flow ID 用 sha256 哈希，运维在 Dex Web 中无法直接按 meter ID 找到 run；consumption 的 reference 是隐式的（传整个 `Reading`，靠 docstring 说明按 `(meter_id, sequence)` 去重），没有显式 reference 参数；`check_leak` 的结果被忽略；外部服务是模块级函数，没有注入；Attribute 名 `completed` 偏泛，`readings-done` 一类更精确。
- rubric 没覆盖的优点：校验放在 controller 入口；RPC 也带 per-reading `request_id`；README 写清了顺序假设（并发请求按 Dex 提交顺序）、计数口径和重试语义；controller 的 shutdown 顺序（先停 Worker 再关 Client 和 cache）正确。
- 无失败项，无需对应 skill 指引；若遵循 skill「Prefer Complete, Precise Names」和 Root Flow admission 的可读 Flow ID 习惯，可进一步改进命名与可观测性。

rubric_passed/rubric_total: 8/8
