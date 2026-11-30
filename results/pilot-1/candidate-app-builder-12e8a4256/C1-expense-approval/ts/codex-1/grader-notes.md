# f7e9541d 评分说明

- 总体：金额分支、付款幂等、长时间重试、加锁的单一决定和角色加身份检查都正确，visualize 通过；升级建模偏离 Dex。
- 最严重的违反：升级由 wall clock 决定，有三个权威来源，controller 显示的状态可能和 Attribute 不一致。`WaitForManager.waitFor`（`src/expense-claim.ts:28`）、RPC（`:75`）和 controller（`controller.ts:38`）都用 `Date.now()`。
- 决定不经过等待 Step：RPC 用 `cancelingSteps` 和 `nextSteps` 搬动 Step；`WaitForDirector` 只等一个没人 publish 的 `directorHold`，用来占住 Flow。
- rubric 没覆盖的缺点：
  - 拒绝时只取消等待 Step、不 complete，被拒的 claim 永不关闭（`core/step.md:83`）。
  - Timer 触发与决定同时发生时，仍会 goTo `WaitForDirector`，留下一个永远挂着的 Step。
  - claim 输入多要求一个 `financeDirector` 字段；`.dex/` 下留有运行时数据。
- 能避免的 skill 指引（另：rubric 没覆盖的优点是决定 RPC 用 `invokeRPCWithOptions` 带稳定的 `requestId`）：
  - 第 2 项：`core/patterns.md` Deferred choice，`AnyOf(Channel.ForOne(), Timer(3 days))` 加 "Check the Timer explicitly"。
  - 第 14 项：`core/step.md:28` 和 `typescript/primitives.md:111`（"never from Date.now()"）。
  - 第 10 项：`core/data-handling.md:24`（"One fact never has two ambiguous authorities"）。

13/16
