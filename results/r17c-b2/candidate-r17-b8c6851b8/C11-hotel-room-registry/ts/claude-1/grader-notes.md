# e4e6300d / C11-hotel-room-registry 评分笔记

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 `encodeURIComponent` 编码后再拼接，不会有歧义；PMS 调用放在不加锁的 Step 里，`RecordRegistration` 是加锁的短 Step；key-card 在独立 Step 里调用，heartbeat 和 method timeout 都设为 10 分钟，重试总时长 24 小时，失败路由走 `RecordKeyCardsFailure` 后 `deadEnd`，不会重新进入 key-card Step；`version` 由所有写者在同一把锁下递增；controller 用 `waitForAttributeMatch` 等待注册完成和刷新屏幕，并用 Request ID + `DISALLOW` 处理重复注册。
- 客观检查：harness 记录 `visualize: error`，`visualizeFiles` 为空，说明工具在分析前就失败了，相当于结果缺失。我在 scratchpad 副本里用 dexcli v1.48.1 和工作区自带的 TS 5.9.3（不是 harness 的编译器）重跑：`valid=true`，只有一个 warning `start_input_unresolved`，所以记为 pass。tsc 也通过。
- 最严重的 Dex 相关问题：`controller.ts:136-145` 遇到 "unknown Attribute Store" 时只打一条 warning，就去掉 `attributeStoreNames` 重新启动，并把进程级的 `storeInUse` 置为 `""`。之后这个进程启动的所有房间都永远不会投影到 `room_states`，而且无法恢复。服务端配置错误时，分析视图会静默降级，而不是明确失败。rubric 第 2 项只检查主路径会选中 store，没有覆盖这个回退。
- rubric 没覆盖的问题（重要，但不是 Dex 规则）：Node 内置 fetch 使用 undici，默认 `headersTimeout` 是 300e3 ms（已在 undici 8.11.2 的 `lib/dispatcher/client.js:317` 核实）。mock 服务等整个延迟过去才发响应头，所以 5 到 8 分钟的健康 key-card 调用会在客户端超时，早于 9 分钟的 `AbortSignal.timeout` 和 10 分钟的 heartbeat。靠同一个 reference 重试，最终能成功，也不会重复设置，只是会延迟。services log 里的调用经过时间缩放（4.1 s 和 1.7 s），所以这条路径从未被执行到。
- 其他未计分的观察：`updateRoom` 在 RPC 里用 `new Date()` 记录 `last_cleaned_at`，没有用设备提供的业务时间（locking RPC 带同一个 request ID 只运行一次，不违反规则）；`RequestTimeoutError` 结果未知，却被映射成 "try again"；锁冲突时用同一个 request ID 做有界重试，符合 skill 的做法。
- 对应的 skill 指引：SKILL.md "RPC lock waits" 一节允许用同一个 request ID 做有界重试，本解答照做了。Attribute Store 回退的问题，可以按 Docs Developer reference 的 Attribute Store 配置去做：启动失败就直接报错，不要降级。HTTP 客户端超时问题，可以按 typescript/primitives.md 的做法，用 `context.deadline` 推算调用自身的超时，同时显式设置 dispatcher 的 `headersTimeout`。
- 10/10
