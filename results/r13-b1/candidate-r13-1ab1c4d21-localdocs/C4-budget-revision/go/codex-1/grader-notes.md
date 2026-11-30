# 896d3f25 / C4-budget-revision 评分说明

- 整体质量高：编译和 `dexcli visualize` 都通过；调用了提供的 approvals 和 spreadsheet 服务，没有自写替身；check、open、compute、save 都在 Execute 中，documented failures（unavailable、409 obsolete）都处理了。
- 互斥没有用 skill 推荐的单 token Channel，而是用唯一的消费链 `nextAdjustment`：它从 `approvals` Channel 一次取一条，串行走完 open/compute/save 才回去取下一条。互斥、不受失败/撤回阻塞、无固定顺序这几项保证与 token 等价，所以第 2、5、7、9、13 项按“不同机制但等价”判为通过。
- 报告用 `RoundReport` Attribute 加 `Remaining` 计数。只有消费链写 Attribute，并行的 check 分支不写，所以没有读改写竞争。完成时 `GracefulComplete(report)`，Client 通过 `WaitForFlow` + `DecodeSingleOutput` 读取。
- 时间预算正确：check 4h30s、compute 5m30s，方法超时和 heartbeat 超时都设了；重试 2 次且有 TotalDuration；HTTP 请求用从 `dex.Context` 派生的 context，可被取消。
- 最严重的 Dex 规则问题：没有严重违规。小风险：`nextAdjustment` 没有 ExecuteFailure 路由（参考答案给 handoff 加了路由）。它只做 Channel 和 Attribute 操作，正常不会失败；但一旦平台错误耗尽重试，整个 round 会失败，而不只是一个部门失败。
- rubric 没覆盖的问题：save_sheet 是写操作，服务没有文档化的幂等，但重试时会再次调用。代码发了 `Idempotency-Key`，README 也承认这依赖服务端支持。services-summary 里 6 个部门的 save 被应用了两次，来自早期版本：`sheet_version` 解码失败（见 first-history.json），HTTP 200 的 save 因此被重试。最终代码已删掉该字段，但 “effect 成功、Step 随后失败” 时重复保存的风险依然存在。
- rubric 也没覆盖的优点：输入校验（部门重复、金额非有限数）；带 RequestID 且忽略 AlreadyStarted 的幂等启动；MaxDepartments 与 Worker 并发槽位对齐。
- 若照 skill 的 Critical section 模式（单 token + 纯 handoff Step，handoff 也带失败路由）做，可以避免 handoff 没有失败路由这一小风险。
- 15/15
