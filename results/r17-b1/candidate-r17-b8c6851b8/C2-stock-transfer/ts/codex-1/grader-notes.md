# 239572c7 / C2-stock-transfer 评分说明

- 整体质量较高：CheckStock 先查库存，四个 stage 各自一个 Step，1 小时 `totalDurationMs` 加 `ExecuteFailure.proceedTo(BeginReversal)`，ReverseTransfer 按倒序撤销已尝试的 stage（含可能 timeout-after-apply 的失败 stage），1 天重试预算后转到 RecordIncompleteReversal；reference 为 `warehouse-transfer:<flowId>:<stage>` 与 `:reverse`，稳定且逐操作唯一，`services-summary.json` 无重复应用。
- 客观结果：compile pass；job.json 中 visualize 为 error（工作区无 node_modules），我在 scratchpad 副本里 `npm ci` 后重跑 `dexcli visualize --schema-version 2.0`（dexcli 1.48.1），`valid` true，仅两个 warning（`start_input_unresolved`、`unused_resource`），记为 pass。
- 最严重的 Dex 规则问题（第 13 项不通过）：`operation-deadline` Attribute 用 `Date.now()` 计算（`transfer-flow.ts:39,174`，`controller.ts:75`），`requestSignal` 过期就抛错，并把每次请求超时截到剩余预算。截止时间锚定在 Worker/controller 本地时钟、且早于 Step 的首次投递，Worker 停机后恢复时 stage 会不发请求直接失败并触发撤销；同时会截断正在进行的调用。
- 对应 skill：`dex-app-builder/SKILL.md` 的 Must "Do not compute a retry deadline or remaining retry budget in a method"（约 365 行）和 `references/core/self-check.md` 的同名检查项，照做即可避免；超时应按调用和 method timeout 设定。
- 评分标准未覆盖的问题：ReverseTransfer 某个撤销失败时 `continue` 继续撤销更早的 stage，失败重试时实际顺序可能不是严格倒序（最终状态一致，未扣分）；CheckStock 的读取重试耗尽后转为 failed（`RecordStockCheckFailure`），合理。
- 评分标准未覆盖的优点：用 heartbeat 记录已确认的撤销以减少重复调用；controller 用 `requestId` + `IdReusePolicy.DISALLOW` 去重重复 start，并在 ID 冲突时返回 409。
- 额外 Attribute `transfer-request` 已在 schema 中声明，仅由 controller 写入，visualize 报 `unused_resource` warning，不影响正确性。

13/14
