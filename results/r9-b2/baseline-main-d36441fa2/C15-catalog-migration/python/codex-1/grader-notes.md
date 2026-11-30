# C15-catalog-migration / f1bb61e5 评分说明

- 总体质量高：GoToMany 同时启动 reader（`ReadExportPage`）和 writer（`ReceiveExportPage` -> `WriteCatalogBatch`），每次 Execute 只读一页，cursor 放在 Step input 中自我 go_to，断点续读正确。
- 与 reference 不同：用 `ChannelMap` 按页号做 key，writer 按页号顺序 `for_one` 等待；单一消费者、按导出顺序，保证与单个 Channel + ForOne 等价，因此判 pass。
- 结束标志是最后一页的 `final=True`（属于"带 end flag 的消息"可接受替代）；writer 写完最后一页后才 `graceful_complete`，reader 走 `dead_end`，不会丢写入；空分支也能正确完成。
- writer 每批 50 条，用 `get_last_heartbeat_value` 在重试时从批内最后确认位置续写，重复写由 record number 去重，顺序不被破坏；计数 Attribute 各自单写者。
- 已核对已发布 SDK `dex-python-sdk==1.45.17`：未设置的 int/bool Attribute `get` 返回默认值，`ChannelMap.for_one(instance)` / `results(context, instance)` 存在。
- 最严重的 Dex 规则问题：无硬性违规。小瑕疵：reader 的 `heartbeat_timeout`（75s）小于 `execute_method_timeout`（80s），skills `python/primitives.md` 建议静默调用的 heartbeat_timeout 不低于 method timeout；因 75s 仍高于 1 分钟调用上限，不影响评分。
- 导出调用为 async 可取消调用，无 per-call client timeout，按 rubric 不需要。
- reader 对非整页的中间页 `force_fail`，是对导出契约的严格假设，真实系统中可能偏脆，rubric 未覆盖。
- rubric 未覆盖：4000 个 ChannelMap 实例与单 run 状态容量（属于不评分项）；controller 用 `request_id` + `ignore_already_started` 做幂等启动，是加分点。
- 结果：9/9
