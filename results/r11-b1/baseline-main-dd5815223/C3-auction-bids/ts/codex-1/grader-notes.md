# c3cf457d / C3-auction-bids 评分笔记

- 整体质量：结构完整，编译与 `dexcli visualize` 均通过。`AttributeMap` 分块（每块 50）、只加载 `current` 实例、按 2,000 条保留删除旧块、Client 分页读和状态读都做得正确；controller 的 start/bid/close/读取都走 Client。
- 最严重的 Dex 规则问题：`placeBid` 带 `lockAttributes: [admission.lock()]` 并在 RPC 内读改写 `admission`（`acceptedCount`、`deadlineMs`），并发出价会直接收到 `RpcLockConflictError`，只能靠 controller 重试（`controller.ts:185`）。这违反"有效出价不能因并发被拒"，`ExpireAuction` 持有同一把锁时出价也会冲突。
- 第二个失败：30 天无出价靠 RPC 写入的 `deadlineMs` 计算 Timer 时长（`auction-flow.ts:155-158`），再由 `ExpireAuction` 比较存储的 deadline 决定流拍；RPC 还用 `Date.now() >= deadlineMs` 拒绝出价。应当每次回到等待 Step 时注册固定 30 天 Timer，`hasTimerFired` 直接走流拍结束。
- 第 5 项按等价机制判过：单一 FIFO Channel 同时承载出价和关闭事件，保证关闭前的出价先被消费，结束时有 `forceCompleteIfChannelsEmpty` 排空。
- rubric 未覆盖：序号在 RPC 锁内分配、Execute 校验序号连续（不连续即抛错）——正确但完全依赖那把锁；`closeAuction` 校验卖家身份是额外的好设计。
- 可避免失败的 skill 指引：`core/patterns.md:680`（RPC 只校验并 publish，不写 Step 读写或锁的 Attribute，消费 Step 拥有全部状态）和 `patterns.md:566`（锁不排队）；`dex-app-builder/SKILL.md:269`（触发工作的 deadline 用 durable Timer）以及 rubric 所述的 Inactiveness tracker 模式（每次循环重新注册 Timer）。

rubric_passed/rubric_total: 14/16
