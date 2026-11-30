# 2a5fdb1d / C8-parking-revenue-sync 评分笔记

- 整体质量高：一个 `ParkingAgreement` Flow，`goToMany(BookExport, AwaitOccurrence)` 保证慢导出不影响节奏，且 Timer 触发时用 `input.due` 锚定下一次（无漂移）；run-now/skip 走 `AnyOf(Timer, commands.forOne())`；`ChannelMap` 按导出编号分发 retry/skip，RPC 在 `state` 锁下检查 `failed` 并同一 commit 改成 `booking`，保证每个失败导出只接受一个决定；最后一次用 `gracefulComplete`，不会取消待决的 operator wait。
- 重试预算正确：`maximumAttempts: 3`、`totalDurationMs: 21_700_000` 覆盖 3 次 2 小时尝试加 backoff，并设了 `heartbeatTimeoutMs` 和外部调用的 `AbortSignal.timeout`。
- 最严重的 Dex 规则问题：所有导出记录 `exports[]`（最多 1000 条，含时间窗、reference、错误原文）放在单个 `agreement` Attribute 里，每次变化整体重写。这违反 skill 的 "Bound growing collections ... never in one Attribute rewritten on each change"，有超出 Attribute 大小上限和写放大的风险；应改为按导出编号的 AttributeMap（精确实例锁和加载），单独 Attribute 只放 `done` 计数。
- 次要问题：所有 Step 和两个 RPC 都锁整个 `state`，RPC 在 Step 执行时会遇到 `RpcLockConflictError`，controller 没有有界重试；`OpenAgreement` 对非法 count 抛普通 Error，可能按默认重试策略反复重试（controller 已提前校验，影响小）；单个 Channel 承载两种命令可以接受。
- rubric 遗漏：没有检查 Attribute 无界或大集合增长、锁粒度导致的 RPC 冲突，也没有检查 skip 后下一次导出是否把被跳过时段的金额一起汇总（本解法保留 `windowStart`，做得正确）。
- 若遵循 SKILL.md "Bound growing collections" 和 backend-implementation.md 的 "Keyed or growing records → AttributeMap with exact loads and locks" 指引，即可避免上述主要问题。

rubric_passed/rubric_total = 12/12
