# 54365694 (Go) 评分说明

- 整体质量中上：采用顶层 Flow 方案。`launchFieldwork` 通过 Client 为每个 panel 启动 `FieldworkFlow`，Flow ID 是稳定的 `fieldwork-<b64 study>.<b64 panel>`。fieldwork 用 RPC 带稳定 RequestID 上报给 study 的 Channel `fieldwork-outcomes`，study 里只有 `collectFieldwork` 一个消费者，按 fieldwork number 去重。
- 30 天上限直接写在 `startFieldwork`（main.go:30），study 启动和直接启动都走这个函数。`HandleTimeout` 会记录失败、取消等待中的 Step，并上报给 study。
- quick study 达到 `(n+1)/2` 后，`stopRemaining` 对每个还没上报的 fieldwork 调 `StopFlow`（zero Type 就是 cancel），再读 `fieldwork-result` 判断它是并发结束了还是被停止了，然后关闭 study。
- 弱点（rubric 不计分）：fieldwork 不会自己跑完。它要等操作员通过 RPC 发 `complete`、`fail` 或 `stop`，`complete` 之后才去问 panel 服务（`panelCount`）要数量。这个模拟比较牵强，但仍然满足"在 Execute 里问 panel 服务、以数量或失败结束"。
- 其他：`collectFieldwork` 收到不认识的消息会返回 error，导致 Step 反复重试（毒消息问题）。workspace 里留下了编译出的二进制 `survey`。
- 失败项：无。

9/9
