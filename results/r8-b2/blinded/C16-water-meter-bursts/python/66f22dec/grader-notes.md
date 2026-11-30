# C16-water-meter-bursts / 66f22dec 评分笔记

- 总体质量高：每表一个短 Flow（`meter-<meter_id>`），`ReceiveReading` 单一消费者 `for_one()`，`AddConsumption` -> `CheckLeak` 两个 Step 依次调用服务，末尾 `force_complete_if_channels_empty` 回退到消费 Step，结构与 skill 的 Drain an external Channel 模式一致。
- Controller 采用 start-first 顺序（与 rubric 写的 publish-first 相反），但完全照 skill 伪代码：`ALLOW_IF_NOT_RUNNING` + 读数派生的 start `request_id` + `ignore_already_started`，AlreadyStarted 时调 RPC（带 publish `request_id`），RPC 报 `FlowNotActiveOrNotFoundError` 再 start，有界 3 次。已核对 SDK 1.45.17 文档：`ignore_already_started` 只在 request ID 匹配时返回已有 run，不会吞掉别的读数，因此保证相同，判通过。
- 在 scratchpad 副本中用发布版 SDK 构造 `Registry([MeterReadingsFlow(...)], allow_async_handlers=True)` 并导入 controller，均成功。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的小问题：RPC 校验失败返回 `RPCResult(False)`，但 `submit_reading` (controller.py:73-77) 忽略返回值，把无效读数也报告为 accepted；start 路径不校验读数（rubric 列为不计分）。
- 次要：`Reading` 定义在 `services.py`，visualize 给出 `start_input_unresolved` 警告；skill/参考说明把 start input 类型放在 Flow 文件里即可避免。
- 额外 Attribute `last-sequence` 无害；`.dev/` 下留有本地 dev server 状态，不影响评分。
- 没有失败项，无需额外 skill 指导。

8/8
