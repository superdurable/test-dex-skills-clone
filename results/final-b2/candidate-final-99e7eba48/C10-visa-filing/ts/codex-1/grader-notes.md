# 1ba475a2 grader notes (TypeScript)

- 整体质量中上：设计正确：提交 + ExecuteFailure、轮询与 AnyOf(3 天 Timer, Channel) watchdog 并行且共享锁，Timer 与结果同时到达时会重新判断；handler 取消所有 Step 后进入 Expire，可以关闭。
- 非常规设计：轮询 Execute 通过模块级全局 `holder` 拿 Client，调用本 Flow 的 RPC 提交状态；全部状态放在一个 JSON snapshot Attribute 里。
- 最严重的问题：轮询的状态查询和自调用 RPC 都没有单次超时。
- controller 未显式写 `timeoutPolicy: HANDLER`，靠 SDK 的 DEFAULT 解析为 HANDLER（Flow 实现了 handleTimeout），结果等价。
- rubric 未覆盖：没有 case number 也会按 reference 撤回（可以接受）；通知用 reference 作为 key。
- 失败项原因：
  - item 2: `agent-slip` — typescript/patterns.md:99 "Use `AbortSignal.timeout(ms)` for each provider call"；core/patterns.md:335 "Never: Call an external system without its own timeout."

rubric: 10/11
