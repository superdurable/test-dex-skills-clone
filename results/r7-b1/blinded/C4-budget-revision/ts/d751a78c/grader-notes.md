# d751a78c / C4-budget-revision 评分说明

- 整体质量高：`src/budget.ts` 完整实现了 critical-section 模式：`goToMany` 并行 `CheckApproval`，单一 `budget-token` Channel + `forOne` 交接，open/compute/save 三个独立 Step 各自 `maximumAttempts: 2` 且都 `ExecuteFailure.proceedTo(RecordFailure)`，`adjustments-finished` Channel `forN(count)` 汇合，报告同时是完成输出和 `round-report` Attribute。
- 共享的 `RecordFailure` 同时处理审批失败和区段内失败，靠输入里的 `startedAt` 判断是否持有 token；SDK 1.45.16 `ExecuteFailure.proceedTo` 文档写明 fallback 收到失败 Step 的输入，所以这一判断成立，审批失败不会误放 token。
- 开始时间取在拿到 token 后、open 之前（`EnterRevision.execute`），比参考答案（compute 时）更贴近"开始被应用"，按第 7 条判通过。
- 没有发现 Dex 规则违规：WaitFor 只等 Channel，没有外部调用；Channel/Attribute 都在 schema 中声明；没有取消路径。
- 客观检查：compile 通过；visualize 记为 fail，但失败全部来自 agent 复制进工作区、且已在 `.gitignore` 中忽略的 `examples/critical.ts`、`examples/parallel.ts`（缺 `dex:group`/`dex:explanation`）；解答本身 `src/budget.ts` 的 visualize 通过且无诊断。
- rubric 没覆盖的不足：controller 的 `read` 只读最终报告 Attribute，回合进行中没有可读的进度状态；`wait` 写死 120s 超时，而审批检查可能持续数小时，真实场景下会过早报错（假服务下不影响）。
- rubric 没覆盖的优点：用 `requestId` + `IdReusePolicy.DISALLOW` 让重复启动幂等、冲突启动报错；空列表直接完成；README 说明了生产替换时需要的幂等键和保存结果对账。
- 无失败项，因此无需对应的 skill 指引；若要改进，可按 skill 的 Attribute 读取指引在区段内维护进度 Attribute，让 controller 中途可读。

14/14
