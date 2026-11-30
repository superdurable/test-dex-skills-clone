# 2b65dadf / C18-translation-accounts 评分笔记

- 总体：Rust 实现可编译、visualize 通过，调用了提供的 vendor 服务（日志无重复 applied，reference 每文档一个）。翻译是独立顶层 Flow（T-<id>），vendor 调用的时间预算、心跳和取消处理做得好；路由、可见性、500 上限都正确。
- 架构偏离：账户 Flow 是一个只有 dead_end Step 的被动账本（`account.rs:211-220`），并发控制靠每个翻译 Flow 的 `AcquirePermit` 用 Timer 每 2-5 秒跨 Flow 轮询 `OfferDocument` RPC / `get_attributes` 抢名额（`translation.rs:327-406`）。
- 最严重的 Dex 规则问题：用跨 Flow 的 Timer 轮询实现 "每账户最多 25 个" 信号量，而不是账户 Flow 内 25 个 worker Step 从共享 Channel 取文档。每账户最多 500 个等待文档持续轮询，名额释放后只有队首轮询到才授予，空名额会闲置多轮。
- 关闭后账户 run 不会结束（只设 `Intake::Closed`），等待中的翻译 Flow 无限期每 3 秒轮询，直到有新文档重开账户。
- 风险（rubric 未覆盖）：账本里的 Ticket 只能由翻译 Flow 的 `ReleaseDocument` 移除；若操作员用 Client/dexcli 直接 StopFlow 一个翻译 Flow 或它异常终止，名额或等待位会永久泄漏。`RetryTranslation` 重试沿用同一 vendor reference，若前次 vendor 已返回结果会拿回旧结果（README 已说明）。
- rubric 未覆盖的优点：`AwaitVendorSettlement` 在结果不确定时保留名额 6 小时，避免超出 vendor 并发；有按翻译号 stop/retry/查询的 RPC 与控制器命令。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md:390`（"At most N jobs run at once per owner…" → Long-lived parent + Back pressure：一个长生命周期 Flow 运行 N 个 worker Step 从共享 Channel 取请求）可避免第 2、4 项失败；`SKILL.md:410`（Flow boundaries：会在每次轮询互相调用的部分通常放在一个 Flow 里）也指出了跨 Flow 轮询的代价；`references/core/patterns/parallel.md:165-186`（关闭时 idle worker 经 graceful completion 结束、run 在最后一个分支结束时完成）可避免第 4 项失败。
- 第 10 项：Rust 阻塞调用场景下有 reqwest 客户端超时（6h30s），符合建议。

rubric_passed/rubric_total: 8/10
