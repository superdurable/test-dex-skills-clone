# 8467c81c grader notes

- 整体质量：业务逻辑正确，结构紧凑。四个 stage 各自一个 Step（1 小时 retry），每个 stage 失败后进对应的 `UndoX` Step（1 天 retry），reference 是 `flowId/stage/forward|reverse`，status 在 start 时通过 `addAttribute` 设成 in progress，controller 用 transferId 作 Flow ID。compile 通过，visualize 不通过。
- 最严重的问题（未扣分）：和“先重做失败 stage 再撤销”同一个设计（TransferFlow.java:55）。故障是永久性的时候，reversal 会被卡住，之前完成的 stage 都撤不回来。
- visualize 失败（rubric 没覆盖）：`apply(c,t,stage,next)` 和 `forward(recovery)` 把 Step class 当参数传，触发 `dynamic_step_target`，visualizer 画不出转移边，出现 9 个 `unreachable_step`；另外没有 `dex:group`/`dex:explanation`。运行时不受影响，但 Dex Web 的 Flow 图不能用。baseline skill（core/cli.md）写的是 visualizer 不支持 Java，所以 skill 本身没要求这些，不算违反 skill。
- rubric 没覆盖到的：start 带 `requestId` + `ignoreAlreadyStarted` + `DISALLOW`，重复 start 能去重；`CheckFailed` 在库存检查本身不可用时把状态标成 failed，合理。
- 如果在 transition 里直接写 Step class literal（FDG 写法，见 dex-app-builder/references/fdg-authoring.md），visualize 就能通过。
- 14/14
