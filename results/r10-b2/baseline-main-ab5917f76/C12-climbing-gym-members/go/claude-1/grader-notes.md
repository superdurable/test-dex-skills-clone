# 56a6d66e / C12-climbing-gym-members 评分说明

- 总体质量高：每个 gym 一个长期 `GymFlow`（Flow ID `gym-<gymID>`），close-gym Channel 关闭整个 Flow；会员目录用 FNV-1a % 1024 的 hash 分区 AttributeMap，check-in 日志用 `current` + 按首序号命名的不可变归档 chunk，结构和参考答案一致。
- 并发处理正确：注册/更新只在调用时 lock+load 目标分区实例，lock 冲突用同一 request ID 重试 8 次后返回 `ErrBusy`（"try again"），partial patch 在锁内合并，不丢更新。
- 查找和翻页没有走 RPC，而是用 Client `GetAttributes` + `ReadAttributeMapInstance` 只读一个实例；保证相同（不加载整个目录、一次快照），按评分规则 2 判通过。
- 最严重的 Dex 规则问题（轻微）：start Step `openGym` 无锁写 `checkin-log-state`（`gym/flow.go:192`），若有调用方在 start Step 执行前就调用 `RecordCheckIn`，游标会被重置为 0 并覆盖日志；Service 通过等待 `gym-status` 规避了，但 Flow 本身没有防护。`dexcli visualize` 的两条 `lock_requirement_not_declared` 警告来自 SDK v1.45.16 没有 `WritesRequireLock` 选项，不算违规。
- rubric 未覆盖：关闭后读取返回 `ErrGymClosed`、重复注册被拒、开 gym 幂等（固定 request ID + IgnoreError），这些都是加分点；`withLockRetry` 只重试 lock 冲突、不重试未知结果的超时（未知结果时调用方拿不到同一 request ID 重发），属于小缺口。
- 无 rubric 失败项。上述竞争可这样避免：同一 Attribute 被 Step 和 RPC 都写时，按 skills 的锁规则让所有写入方共用一把锁；或者让 start Step 不覆盖已有游标，由 RPC 在游标缺失时初始化（代码已能处理 not-found）。
- 9/9
