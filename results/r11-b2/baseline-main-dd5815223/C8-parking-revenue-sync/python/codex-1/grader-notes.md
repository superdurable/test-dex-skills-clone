# 428f7f0b / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 Flow 对应一个 agreement；WaitForExport 用绝对 deadline（`flow_started_at` + 6h，之后 `cutoff + INTERVAL`）锚定节奏，并且用 `go_to_many` 同时启动导出和下一次等待；BookExport 设了 3 次重试、7h total_duration，失败后进入按 export 编号区分的人工恢复分支；最后用 `graceful_complete` 收尾，等所有失败的 export 处理完才结束。
- run-now/skip-next 没有用两个 Channel，而是“加锁的 RPC 写 `Override` Attribute + 在同一次 commit 里 publish 唤醒 Channel”。这在同一个提交里完成，并且在 Execute 里加锁处理了 Timer 与 override 的竞争，保证相同，所以第 3 项通过。
- 没有发现严重的 Dex 规则违反。最值得注意的是 `resolve_failure` 做 read-modify-write 时，锁的是 `AGREEMENT`，不是 `FAILURES` 对应 export 的那一项。SDK 文档要求 read-modify-write 同时 lock 和 load 同一个 AttributeMap instance。这里所有 FAILURES 的写入方都持有 AGREEMENT 锁，按 skills core/rpc.md:33（只有共享的 Attribute 锁能排除其他写入方）和 self-check.md:34，at-most-one-decision 仍然成立，所以第 8 项判通过；代价是锁太粗，决策 RPC 会和调度 Step 冲突（controller 里靠重试 `RpcLockConflictError` 兜底）。
- `dexcli visualize` 报了 2 个 `lock_requirement_not_declared` 警告（agreement、failed-exports），没有声明 `writes_require_lock`。rubric 不检查这一点。
- rubric 没覆盖到的优点：决策命令带 round，防止旧的决策作用到下一轮失败上；每次 export 的金额在 PrepareExport 里先 checkpoint，再调用 ledger；scheduled skip 时 takings 窗口顺延，不丢收入；RPC 用 request_id 去重。
- rubric 没覆盖到的问题：测试用的钩子 `reject_first_round` 放进了生产 start input；`heartbeat_timeout` 等于 2h，但没有显式 heartbeat；failed-export skip 后那段 takings 窗口没有入账（README 有说明）；工作区 `.local/` 里留下了大量 dev 状态和日志文件。
- 可避免上述问题的 skill 指引：dex-sdk 中 RPC read-modify-write 要 lock+load 同一个 AttributeMap instance 的规则（RPCInvokeOptions 文档）；dexcli visualize 警告给出的 `writes_require_lock` 建议。

rubric_passed/rubric_total: 12/12
