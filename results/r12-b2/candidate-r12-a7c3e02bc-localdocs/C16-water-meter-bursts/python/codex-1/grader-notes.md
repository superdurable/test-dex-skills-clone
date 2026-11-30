# C16 water meter bursts / 255eb525 评分笔记

- 总体质量高：每个 meter 一个稳定 Flow ID，start input 先处理、之后单一 Step 以 `READINGS.for_one()` 按序消费；`CheckForLeaks` 用 `force_complete_if_channels_empty` 原子关闭并回退到 `RecordConsumption`；两次服务调用都在 Execute 里；RPC 只 publish。objective compile/visualize 均 pass，`.local/verify.log` 显示 FIFO、去重、关闭竞态都做过实测。
- controller 采用 start-first（`ALLOW_IF_NOT_RUNNING` + `request_id=start:<seq>` + `ignore_already_started`，AlreadyStarted 时 invoke RPC，FlowClosing/NotActive/NotFound 时重试），与 rubric 的 publish-first 顺序不同，但保证等价：不丢读数、完成后重发返回原 run、不吞错误，按评分规则 2 判 pass。代价是 burst 期间每条读数多一次失败的 start 往返。
- 最严重的 Dex 规则问题（不影响 rubric）：`MeterController` 用按 meter 的进程内 `asyncio.Lock`（controller.py:48,59）串行化 admission，触及 skill「Root Flow admission」中「Never add ... lock ... to serialize starts」；多进程部署时也不成立（README 只能要求按 meter 路由）。rubric 已说明并发 gateway 请求的顺序不要求，Dex 的 Flow ID + Channel 已足够，这把锁是多余的。
- rubric 未覆盖的点：leak check 的结果被丢弃（meter_flow.py:72），没有任何业务后果或可见状态；done count 按 run 计数、新 run 归零（与参考一致）；controller 对 UNAVAILABLE 无上限重试；start request ID 只含 sequence，依赖 Flow ID 作用域区分 meter（成立）。
- 若遵循 skill `dex-app-builder/references/core/patterns.md#root-flow-admission`（不加锁串行化 start）即可去掉上述锁；其余无失败项。

8/8
