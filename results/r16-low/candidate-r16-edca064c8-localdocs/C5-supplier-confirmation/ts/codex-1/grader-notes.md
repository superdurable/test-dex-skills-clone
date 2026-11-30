# bab39999 / C5-supplier-confirmation 评分备注

- 整体质量高：一个 `decide` RPC 在与 `AwaitOrderDecision` Execute 共享的 `decisionLock` 下写入结果并发布 `decisionRecorded`，等待 Step 用 `Wait.anyOf(channel, Timer)` 唤醒，Execute 按已记录结果路由，Timer 分支显式检查 `hasTimerFired()`。
- fulfilment 只在确认分支的 Execute 里调用真实服务，带 purchase_order_number 和稳定的 `Idempotency-Key`，有重试预算和 `RecordFulfilmentFailure` 失败路由；服务日志无重复 apply。
- 没有发现违反 Dex 规则的严重问题。
- 需要注意（不扣分）：WaitFor 里 Timer 时长用 `flowStartedAt + 48h - Date.now()` 计算（src/purchase-order.ts:67），锚定 Dex 记录的启动时间，结果等价；RPC 也用 Worker 的 `Date.now()` 对比同一截止时间关闭窗口（:180），属于同一业务截止时间的结果等价 guard，但依赖 Worker 与 server 时钟同步（README 已说明）。
- 设计偏复杂：controller 在同一毫秒内把多个动作合成一个批次再调用一个 RPC（src/controller.ts:96-119），以实现"同时到达确认优先"；这在定义 (a) 下其实不必要，单实例 controller 的假设也限制了扩展。
- rubric 未覆盖：单个 void Channel 只做唤醒、note 存在 Attribute 里而非 Channel；fulfilment 4xx 被当作 needs_attention 完成而非失败；这些都合理。
- 客观项：compile 通过；harness 的 visualize 结果为 error 且 visualizeFiles 为空，疑似 harness 自身未能运行（工作区无 node_modules），记为 skipped；agent 自己的 `.local/graph.log` 显示 `valid: true`。
- 若遵循 skill 中"截止时间用 Timer 表达、Execute/RPC 不读本地时钟"的指导，可以去掉两处 `Date.now()` 依赖。

13/13
