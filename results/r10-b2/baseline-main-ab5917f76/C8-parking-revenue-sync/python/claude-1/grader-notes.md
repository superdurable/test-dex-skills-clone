# C8-parking-revenue-sync / 0be83d93 评分笔记

- 整体质量高：一个 Flow 对应一个 agreement，`AwaitNextExport` 用 `go_to_many(AwaitNextExport, RunExport)` 同一 commit 启动导出和下一次等待，并按 `next_due` 锚定节奏（timer tick 为 due + 6h，operator 操作为 now + 6h），不受导出耗时影响。
- 导出 reference 为 `<flowId>:export:<n>`，作为 Step input 传递，跨 retry 和 operator retry 稳定；RetryPolicy 3 次、total_duration 9h 覆盖 3 次 2.5h 的慢尝试。
- 失败恢复：`RecordExportFailure` 把编号和 `recovery_error.detail` 写进 AttributeMap，`AwaitOperatorDecision` 按 ChannelMap key 等待 retry|skip；决策 RPC 在调用端传入精确实例 lock+load，检查并声明 decision，同一 commit 发布，满足每个失败导出至多一个决策。
- 完成条件用显式计数 done（booked + skipped）>= TOTAL 后 `graceful_complete`，不会在 operator 等待未决时结束。
- 最严重的 Dex 规则问题（不影响评分）：`failed-exports` 的锁只在 controller 调用端传入（api.py:46-49），Flow 的 `@rpc` 没声明锁，`dexcli visualize` 报 `lock_requirement_not_declared`；其他客户端不带锁调用就失去至多一次决策保证。Step 端的 set/delete 是按流程顺序的 blind write，目前没有真实竞争。
- 次要问题：导出次数只在 `api.start` 校验为正（api.py:22），Flow 本身不校验；`RecordExportOutcome` 依赖 start 时 `with_attribute(TOTAL, ...)`，别的入口不设就会 `TOTAL.get` 为 None 报错。
- 次要问题：run-now 和 skip 共用一个 Channel 用字符串值区分，rubric 要求两个 Channel，按等价设计判通过；get_status 列表会短暂包含已决策但未消费的条目。
- rubric 未覆盖的优点：拒绝超过剩余导出数的 operator 命令（pending_commands 计数在 PROGRESS 锁下），导出窗口按 cutoff 连续计算。
- 若遵循 skill `references/core/rpc.md`（read-modify-write 的 RPC 同时把实例作为 lock 和 load）并在 Flow 端声明锁要求、以及在 start Step 内校验 input，即可消除上述 visualize 警告与校验缺口。
- rubric_passed/rubric_total: 12/12
