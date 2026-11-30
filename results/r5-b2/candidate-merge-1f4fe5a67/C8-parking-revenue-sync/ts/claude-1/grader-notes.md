# 35ce18c0 grader notes (C8, TypeScript)

- 整体质量高：锚定式 Cron（dueAtMs 链式 +6h），GoToMany 防漂移；ExecuteFailure 路由记录 `recoveryError.detail` 和 errorType；按 export 编号 keyed 的决策 ChannelMap；决策 RPC 在 `progress` 锁下检查 `decisionRequested` 为空、标记并发布，同一提交内认领。
- 测试用 `client.skipTimer` 跳过真实 6h Timer，没有缩短业务时长，符合 owner 规则。
- 小问题（rubric 未覆盖）：run-now 和 skip 共用一个带载荷的 Channel（等价）；`pendingCommands` 计数防止排程超额，做得细；整个状态是一个 JSON Attribute，360 次导出时 failedExports 列表规模可接受。controller 对锁冲突有有界重试，符合 rpc.md “Lock conflicts are explicit contention”。
- devDependencies 写了 typescript 7.0.2，但 harness 用 5.9.3 跑过 visualize，typecheck 也通过。
- 没有失败项。
- 12/12
