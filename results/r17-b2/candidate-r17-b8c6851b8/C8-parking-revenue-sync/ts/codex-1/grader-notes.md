# 075b0120 C8-parking-revenue-sync 评分笔记

- 总体质量高：设计与参考不同但正确。一个 Attribute `agreement-state`（`writesRequireLock`）集中保存计数、锚定的下次到期时间和失败列表；所有写入方都持锁，且持锁的 Step 都不做外部调用（ReadTakings/BookExport 不持锁），符合 skill 的锁规则。
- 调度用锚定时间（`nextDueAtMs`，每次 +6h），比参考的相对 Timer 更不容易漂移；`goToMany(ReadTakings, ScheduleExport)` 保证慢导出不影响节奏。
- run-now/skip-next 不用 Channel，改由 RPC 在锁内分配 slot、按类型取消唯一的 ScheduleExport 并启动后续 Step；ScheduleExport.execute 持同一把锁，Timer 和 RPC 不会同时占用一个 slot。等价于 `AnyOf(Timer, Channel)`。
- 人工恢复不用 operator-wait Step：失败分支 DeadEnd，`resolveFailedExport(n)` 在锁内检查并删除失败条目、同一次提交启动 BookExport 或记为 skip；每个失败只接受一次决定，没有残留消息。结束由 booked+skipped===total 的显式计数加 `gracefulComplete` 完成。
- 拆成 ReadTakings + BookExport，金额先持久化，重试和人工重试时金额与 reference 都不变；服务日志显示同一 reference 多次请求，没有重复入账。
- 时间预算正确：method/heartbeat timeout 2h+30s，3 次尝试，total 7h；HTTP 调用传了 `cancellationSignal` 和 2h+10s 客户端超时。
- 最严重的 Dex 规则问题：无。次要问题：导出数量只在 controller 校验正数，Flow 本身不校验也不在缺少初始 Attribute 时失败（`loadState` 抛错，会在 WaitFor 里一直重试到默认总时长）；Flow 内校验（参考的 StartAgreement）更稳。
- 次要：start 的 requestId 只由导出数量生成，不含 agreementId，依赖 request ID 按 Flow ID 隔离；workspace 里留下了 `.verify/`（日志、pid、server 状态）。
- visualize：harness 记录为 error。我在 workspace 只读重跑，报 `typescript_analyzer_failed`（workspace 没有 node_modules，属环境问题），所以记为 skipped；代理自己生成的 `.verify/agreement.fdg.json` 是 `valid: true`，没有 diagnostics。
- rubric 没覆盖的地方：第 3、7、8 项都写了 Channel/ChannelMap 的具体机制，这份解答用 RPC + 锁 + 按类型取消 Step 达到同样保证，按第 2 条评分规则判通过；rubric 没有检查 Flow 内的输入校验。
- 对应 skill：Flow 内校验 start 输入属于 Step/Flow 起点的写法；本解答遵守了 SKILL.md 中「持 RPC 锁的 Step 不做外部调用」和「RPC 按 Step 类型取消，只在同时只有一个该类型 Step 时安全」两条。

12/12
