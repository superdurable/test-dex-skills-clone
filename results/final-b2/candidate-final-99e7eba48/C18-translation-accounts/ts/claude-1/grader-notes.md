# f4912b41 (TypeScript) grader notes

- 整体质量高：TranslationFlow 同时承担 submission 与 translation，VendorAccountFlow 是单 Step 事件循环，RPC 只把 offer/finished/close 事件 publish 到一个 Channel，由一个 Step 按顺序应用并通过 RPC 回送 start/reoffer 决定。
- 用 round 编号区分每轮 offer：迟到的旧决定被忽略，放弃的旧 round 会释放 running 槽位，重复 offer 幂等；Timer 唤醒时用 describeFlow 回收被 stop 的 translation。
- 设计与 reference 不同（拒绝是异步的 reoffer 决定，关闭靠同一 Channel 的串行处理而非共享锁），但 500/25 上限、关闭、不丢失、重开的保证等价，按规则 2 判 pass。
- 需要注意的风险（rubric 未覆盖）：所有 offer 都先进 accountEvents Channel，突发提交时这个事件 Channel 会暂时增长（等待列表本身不超过 500）；ProcessAccountEvents 有 20 次 / 1 小时的重试且无 failure route，账户 Flow 失败时 AwaitAdmissionDecision 中的 translation 会一直等；Worker 在 Client 注入 DexRuntime 之前就已启动（application.ts:65-72），最早的 Step 可能先失败再重试。
- 无明显 Dex 规则违反。
- 9/9
