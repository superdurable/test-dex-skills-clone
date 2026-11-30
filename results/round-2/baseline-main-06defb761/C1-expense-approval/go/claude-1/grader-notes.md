# cb503b00 评分笔记

- 整体质量：高。每个角色一个决定 RPC，都锁 `claim-status`，原子地检查、写入决定并发布；状态、待决人、决定角色和评论都放在独立 Attribute 中，控制器用 GetAttributes 读取。拒绝以带专用 gRPC code 的错误返回，控制器转换为 `ErrDecisionNotAccepted`。
- 唯一失分（2）：3 天期限被做成 Flow 构造参数（`NewExpenseClaimFlow(payroll, managerDeadline)`），`cmd/demo` 默认 `-manager-deadline 5s`。按 owner 规则，演示脚本缩短业务时长判为不通过；应保持 3 天常量，测试或演示用 `SkipTimer` / `dexcli flow skip-timer`。
- 最严重的 Dex 规则问题：`pausePayrollRetry` 用 1 小时 Timer 循环回到付款 Step，近似 skill 禁止的“用 Timer 循环轮询外部系统”（timer.md、patterns.md Polling）；它只在 24h 重试耗尽后触发，影响有限，rubric 未计分。
- rubric 未覆盖：`SubmitClaim` 的 RequestID 只由 claim 号决定，同号不同内容会静默成功，与注释中的 `ErrClaimExists` 不符；拒绝依赖 gRPC status code 分类，而不是 SDK 类型化错误；额外的 Dex Web Action 和权限声明不计分。
- 可避免失败的 skill 指引：timer.md（Timer 是持久 Condition，不为测试缩短业务延迟），testing.md 用 SkipTimer 推进 Timer。

15/16
