# 2a8a8c44 / C8-parking-revenue-sync 评分笔记

- 总体质量高：一个 Flow 对应一份 agreement，绝对 deadline（anchored）调度，`go_to_many` 让慢导出不影响节奏；`ReadTakings` 把金额固化为 `BookExport` 的输入，reference 由 Flow ID 和导出序号的 sha256 构成，重试和 Worker 重启都稳定。
- 与参考答案机制不同：run-now/skip-next 和失败导出的 retry/skip 都用持 STATE 锁的事务 RPC 直接改状态、`with_canceling_steps(WaitForExport)` 并用 `next_steps` 启动后续 Step，而不是 Channel + `AnyOf` 等待 Step。因 `WaitForExport.execute` 声明同一把锁、取消在提交时生效，且 DeadEnd 后 Flow 不会因无活动 Step 而关闭（skill step.md），判为满足相同保证。
- `BookExport` 的时间预算完整：3 次尝试、total_duration 8h、method/heartbeat timeout 2h1m，异步 httpx 在 `asyncio.timeout` 下可响应取消。
- 最严重的 Dex 规则问题（不扣分）：`agreement-state` 未声明 `writes_require_lock`，`dexcli visualize` 给出 `lock_requirement_not_declared` 警告；实际所有写入方都持同一把锁，属于声明缺失而非竞态。
- 次要：`InitializeAgreement.execute` 对非正数抛 `ValueError`，在默认重试策略下会反复重试而不是在启动时拒绝；controller 已在 argparse 校验，影响有限。
- 所有状态（计数和失败列表）放在一个单值 Attribute 中，每次写都要整体读改写并争同一把锁；RPC 遇锁冲突时 controller 用同一 request ID 退避重试，处理得当。
- rubric 未覆盖：RPC 取消步骤的方案依赖"同锁序列化 + 提交时取消"，rubric 只描述 Channel 方案；评分者需按 skill rpc.md 的 "Cancel running Steps from an RPC" 规则判断。
- 若遵循 skill attribute.md 的锁声明指引（多写入方时声明 `writes_require_lock`），可消除 visualize 警告。
- 12/12
