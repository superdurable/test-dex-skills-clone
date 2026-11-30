# 4d9de1d4 (TypeScript) 评分笔记

- 设计简洁正确：单个 `Dispatch` 调度器在 `counts` 锁下维护 waiting/grading/graded，`grading < 10` 时才取答卷，每张答卷 fork 一个 `RunGrading`。完成时发到 `completed` Channel，由 `Dispatch` 计数，归零时用 `forceCompleteIfChannelsEmpty(sheets)`。
- 阅卷是顶层 `GradingFlow`，由 `RunGrading` 在 Execute 里启动并用长轮询加心跳等待，属于 rubric 允许的设计。`RunGrading` 没有声明锁，不会挡住调度。
- 提交 RPC 和 `Dispatch` 共用 `counts` 锁，2000 上限不会被并发超额。控制器在启动时用初始 Attribute 写入首批数量。
- 风险（不计分）：阅卷任务没有完成时，`RunGrading` 抛错并无限重试，而且没有失败路由；`completed` 永远收不到消息，会话无法结束。固定返回值的桩让这条路走不到，属于 rubric 的覆盖缺口。
- 没有违反 Dex 规则的地方。
- 9/9
