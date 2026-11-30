# 67ca0138 (Rust) grader notes

- 整体：业务行为正确。Join fork 两个分支，每个分支 ReserveBox（与 stop RPC 共用锁的准入 Step）-> ProcessBox -> Pause（1 分钟 Timer + stop Channel），Finish 等待全部分支后 graceful_complete。
- 最严重的 Dex 规则问题：两种工作共用同一组 Step type（ReserveBox/ProcessBox/Pause），用 input 里的 `Kind` 区分。这是把固定图写成运行时分派，Flow 图上看不出两种工作，也无法按 kind 设置 StepOptions。
- rubric 未覆盖：ProcessBox 没有任何 StepOptions（method timeout 和 heartbeat timeout 都是默认值），5-20 分钟的静默调用会超时（skills `core/step.md:165`）；dex-sdk 钉在 `=1.44.0`，不是最新版。
- 第 10 项按通过处理：Pause/Finish 是泛名，但缺少分 kind 的 Step type 已在第 1 项扣分，不重复扣。
- 失败项原因分类：
  - item 1: skill-gap。这里是手写的两个分支，不是运行时 fan-out，`core/patterns.md:69` 不覆盖；`:71-73` 只是"何时使用"的条件，`core/flow.md:31`（"One Step type can run many times ... Its input distinguishes the executions"）反而支持共用 Step type。缺少的规则：固定的几种不同工作（不同服务、不同职责）必须是不同的 Step type，不能用一个 Step type 加 kind 字段。
- 若遵循 patterns.md 的 Static parallel Steps，用 RecognizeTextBox/CleanUpImagesBox 两个 Step type 即可避免该失败。

rubric_passed/rubric_total: 9/10
