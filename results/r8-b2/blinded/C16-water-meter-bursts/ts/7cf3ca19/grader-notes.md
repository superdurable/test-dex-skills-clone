# 7cf3ca19 / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow ID、单一 Channel 单一消费者、`forceCompleteIfChannelsEmpty` 带 fallback 收尾、两次服务调用都在 Execute、RPC 只发布，compile 与 visualize 均通过且无诊断。
- 控制器用 start-first（`startFlow` + `ALLOW_IF_NOT_RUNNING` + `requestId: start:<seq>` + `ignoreAlreadyStarted`，AlreadyStarted 后 `invokeRPCWithOptions` 带 `queue:<seq>`，NotActive/Closing 后回到 start），与 rubric 写的 RPC-first 不同，但正是 skill `core/patterns.md`「Drain an external Channel」规定的写法，保证等价，判通过。
- 已用 SDK 1.45.16 `options.d.ts` 核实：`ignoreAlreadyStarted` 只在 requestId 与最新 run 的起始请求一致时生效，不会把其他读数启动的活动 run 误当成已接受；匹配优先于 ID reuse policy。
- 最严重的 Dex 规则问题：无。轻微点：控制器用进程内 `pendingAdmissions` Promise 链按 meter 串行化 admission，接近 skill「不加 lock 串行化 start」的边界（虽非持久、只为保序），多进程网关下不提供保证；Flow ID 用 sha256 哈希，运维在 Dex Web 按 meter 查找不直观。
- rubric 未覆盖的优点：瞬时 gRPC 错误有界退避重试并返回 `ReadingAcceptanceUnconfirmedError`；RPC requestId 让活动 run 内的重发不重复入队；README 说明了 requestId 保留窗口外的重放会重复 leak check。
- rubric 未覆盖的风险：requestId `start:<seq>` 不含 meterId（按 Flow ID 作用域，可接受）；若 sequence 号会回绕会违反「不复用 requestId」。
- 无失败项，无需额外 skill 指引。

rubric_passed/rubric_total: 8/8
