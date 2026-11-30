# b4062083 / C4-budget-revision 评分说明

- 整体质量：高。设计与参考答案一致：StartRound 发布唯一 token 并用 `Join.fork` 为每个部门开一个 `CheckAdjustment` 分支；`EnterSection`（`forOne` 交接）→ `OpenDraft` → `ComputeRevision` → `SaveSheet` 三个独立 Step，各自 `maximumAttempts: 2`。
- 每个临界区出口（saved、withdrawn、四个 `*Failed` 失败路由）都恰好归还 token 一次，并通过 `endBranch` 恰好上报一次结果，`AwaitAllOutcomes` 用 `forAllBranches` 汇总，报告写入 Attribute 并作为完成输出。
- 已核对已发布 SDK `@superdurable/dex@1.45.16` 的 `Join`：`endBranch` 返回 dead-end，Join 注册在 `channels` 中是正确用法。
- 最严重的 Dex 规则问题：无。
- 小瑕疵（未计分）：`CheckAdjustment` 的 `heartbeatTimeoutMs`(9h) 大于 `executeMethodTimeoutMs`(8h)，`ComputeRevision` 同理，等于没有心跳检测，且代码不发心跳；`void joinRoundCodec;` 是无用代码；`dexcli visualize` 有 `start_input_unresolved` 警告（`RoundInput` 定义在 `types.ts`，Dex Web 无法生成启动表单）。
- 小瑕疵（未计分）：`SaveSheet` 在保存成功但提交前失败时会重试保存，fake 服务没有幂等键（`openDraft` 有）；真实服务需要按 draft 幂等。
- rubric 未覆盖的加分点：controller 用 `requestId` 哈希 + `IdReusePolicy.DISALLOW` 防止同一轮被不同输入重复启动；`CheckAdjustment` 也有失败路由，审核失败的分支不持 token 且仍上报结果。
- rubric 未覆盖：审核未通过记为 "failed"，prompt 未明确规定，属合理解释。
- 对应 skill 指引：若遵循 FDG 起始 Step 输入类型应在 Flow 文件可解析的建议，可消除 visualize 警告。
14/14
