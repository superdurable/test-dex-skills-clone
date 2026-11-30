# 5c144e4a 评分说明

- 总体：付款幂等、长时间重试、加锁的单一决定和角色检查正确，但核心建模偏离 Dex。
- visualize 失败，有 3 个 error：`this.payroll(...)` 调用函数类型字段触发 `dynamic_class`；`RPCResult` 条件展开触发 `dynamic_step_target`。
- 最严重的违反：升级由 wall clock 决定，同一事实有三个权威来源。`EscalateClaim.waitFor`（`src/claim.ts:29`）、RPC（`:67`）和 controller（`controller.ts:46`）都用 `Date.now()`。
- 金额分支在 controller 里，通过 `InitialAttribute` 传入。Flow 只信任外部写入的状态，调用方能把大额 claim 直接标成 approved。
- rubric 没覆盖的缺点：拒绝时 RPC 只取消等待 Step，没有后续 Step，也不 complete，被拒的 claim 永不关闭（`core/step.md:83`）。
- 能避免的 skill 指引：
  - 第 2 项：`core/patterns.md` Deferred choice，`AnyOf(Channel.ForOne(), Timer(3 days))` 加 "Check the Timer explicitly"。
  - 第 14 项：`core/step.md:28` 和 `typescript/primitives.md:111`（"never from Date.now()"）。
  - 第 1、10 项：`core/data-handling.md:24`（"One fact never has two ambiguous authorities"），业务判断放进 Step。
  - visualize：`typescript/primitives.md` 要求 `RPCResult` 用 plain properties；`dex-app-builder/references/backend-implementation.md:172` 要求交付前跑 `dexcli visualize`。

12/16
