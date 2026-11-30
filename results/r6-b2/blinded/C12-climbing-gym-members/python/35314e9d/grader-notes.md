# 35314e9d / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个 `GymFlow`（`gym-<id>`），会员目录用 SHA-256 % 1024 的 hash-partitioned AttributeMap，签到日志用 100 条一块的 sequentially chunked AttributeMap，canonical_card 在 controller 和 RPC 两侧共用；还写了连真实 server 的测试（并发更新同一会员、250 条签到分页、重复读同页一致）。
- 最严重的 Dex 规则偏差（不致命）：`append_check_in`（gym_flow.py:169-181）对 chunk 实例做 read-modify-write，只 load 不 lock 该实例，靠 `LOG_NEXT_SEQ` 单例锁串行化所有追加。逻辑上正确（所有写 chunk 的路径都持有 head 锁），但不符合 skill「dynamic read-modify-write 同时 lock 和 load 该实例」的字面要求，也导致 visualize 报 `lock_requirement_not_declared`。
- 另一个偏差：会员 RPC 的锁完全由 controller 的调用时选项提供（controller.py:92-95），RPC 自身不声明锁要求；漏传选项的调用方会变成无锁 read-modify-write。skill 允许这种 call-time 锁，但未声明 `writes_require_lock`。
- 设计取舍：没有 `current` 块，最新块按块序号命名，追加前 controller 先读 next-seq 再调用 RPC，过期就返回 `stale` 重试（每次签到两次往返）；按 skill 模式锁 state + `chunks["current"]` 可省掉这一步。
- 分页用绝对序号游标、跨两块读取，页面稳定，rubric 允许；查询和分页用 Client `get_attributes` 读指定实例，而不是 RPC 加 load 选项，保证相同，判通过。
- rubric 未覆盖的点：好的方面有 close 后所有调用都抛 `GymNotOpen`、start 用 request ID 幂等、更新只合并非 None 字段；不足是签到仍走锁冲突+重试（40 次），高峰时多前台并发签到会反复冲突，skill 对频繁并发追加者建议改走 Channel + 单个写入 Step。
- 若遵循 skill `references/core/patterns.md`（sequentially chunked：lock state 和 `chunks["current"]`）与 `references/core/rpc.md:51`（lock 与 load 同一实例），可消除上面的锁偏差和 visualize 警告。

9/9
