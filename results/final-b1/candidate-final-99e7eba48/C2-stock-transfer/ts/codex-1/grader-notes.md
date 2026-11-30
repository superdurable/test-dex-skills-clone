# d9aeb8fe (TypeScript) 评分笔记

- 整体正确但代码压缩、可读性差：四个 stage 各一个 Step，1 小时 retry 后进入单个 RecoverTransfer（1 天 retry）；用 `stage` Attribute 记录最后完成的 stage，先用原 reference 重放不确定的 stage，再倒序撤销。reference 含 `flowStartedAt`（skills 认可的稳定身份来源）。
- 设计风险（rubric 未覆盖）：与 0438fc74 相同，reversal 依赖重放失败的 forward 操作；该操作持续失败时前面的 stage 一天内都无法撤销。README 如实说明了这一点和其他局限。
- 工具现象：visualize 报 RecoverTransfer、RecoveryFailed `unreachable_step`，原因是 `policy(RecoverTransfer)` 把目标作为函数参数传入，analyzer 无法跟踪；运行时路由正确，可视化图不完整。属于 analyzer 局限，未扣分。
- 次要问题：controller 用 initial Attribute 写 "in progress"，CheckStock 也写，冗余。
- 无失败项。

rubric_passed/rubric_total: 14/14
