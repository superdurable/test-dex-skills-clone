# d13ec1d3 / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个短 Flow（`meter-<sha256(meter_id)>`），首条读数作为 start input，后续读数经 `submit_reading` 发布到 `readings` Channel；`RecordConsumption`（唯一 consumer，`for_one`）→ `CheckLeak` 顺序执行，`CheckLeak` 用 `force_complete_if_channels_empty` 原子关闭，fallback 回到 consumer。compile 与 visualize 均 pass，`verify_local.py` 日志显示 11 条读数完成后 done=11，下一次 burst 新 run 正常。
- controller 采用 start-first：`start_flow`（`ALLOW_IF_NOT_RUNNING` + 从读数派生的 request_id + `ignore_already_started=True`），AlreadyStarted 时调用 RPC（带 request_id），not-active 时回到 start，最多 5 轮后返回 503。与 rubric 的 RPC-first 顺序不同，但保证相同（不丢、不重、无竞态），且 skills 的 external publishing 示例描述正是 start-first，因此第 4 项判 pass。代价是 burst 期间每条读数多一次失败的 start 调用。
- 没有发现 Dex 规则违反。
- 较弱的点（rubric 未扣分）：`record_consumption(reading)` 只传整个 reading，没有显式构造 `(meter_id, sequence)` reference 参数，只靠 docstring 说明；RPC 本身不做校验（校验放在 HTTP 层）；`Step[Reading]` 的 fallback 传 `None` 作为 input，类型上不够严谨（参考答案用 `PendingMeterReading { startReading? }`）。
- workspace 里留下了 `*.pid`、`*.log`、`verify-data/`、`test-dev-data/` 等运行产物，不属于交付物，rubric 未覆盖。
- README 写清楚了 gateway 需串行提交同一 meter 的读数、done 计的是交付次数而非唯一读数，以及 reset 语义，这些超出 rubric 的说明是加分项。
- 无失败项，所以没有需要对应的 skill 指引。
8/8
