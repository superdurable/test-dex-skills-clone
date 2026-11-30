# C8 parking revenue sync / c81fe401 评分说明

- 整体质量高：一个 Flow 对应一个 agreement；`goToMany(ExportTakings, WaitForSchedule(n+1))` 保证节奏不受慢 export 影响；`AnyOf(triggerNow, skipNext, Timer 6h)`；reference 用 `flowId:export:n`；3 次重试并显式设置 `totalDurationMs`（7h），`ExecuteFailure` 路由到 `RecordExportFailure` 记录原因；按 export 编号建 `ChannelMap`，decision RPC 在调用时带 AttributeMap instance lock 和 load，检查后同一 commit 里认领；最后一个 export 用 `gracefulComplete`。12 项全部通过。
- 最严重的 Dex 规则问题（rubric 未计分）：`dexcli visualize` 失败。`endBranch` helper 隐藏了 Step 决策（`hidden_dex_decision`，src/export-flow.ts:183/240/291），违反 fdg-authoring 的 "Return Dex decisions directly from Step methods"；`getAgreementStatus` 在 lambda 里调用 `exportsMap.get`（`dynamic_resource_access`，:373）。Flow Definition Graph 因此无法生成。
- rubric 没覆盖的问题：`exportNow`/`skipNextExport` 锁住 `scheduledCount`，但 `WaitForSchedule` 写它时不持锁，RPC 的 lock 不能和 Step 串行；最后一次 wait 执行期间仍可能接受一条之后没人消费的 run-now（属于"不计分的可接受替代"范围）。
- rubric 没覆盖的问题：retry/skip RPC 的锁只在 controller 调用时传入，RPC 声明本身没有锁，别的调用方漏传就失去互斥（reference 也是这样，不扣分）。
- 优点（rubric 未计）：export 窗口 `fromMs/toMs` 在调度 Step 里固定，重试复用；重复 run-now/skip 会被拒绝；`startFlow` 用稳定的 `requestId` 配合 `ignoreAlreadyStarted`。
- 小问题：`toMs` 用 `Date.now()`（在 Execute 中提交，可以接受）；`controller.ts` 的 import 放在文件中间（:72）；`exportsOf` 是空包装。
- 遵循 `dex-app-builder/references/fdg-authoring.md` 的诊断表（每个 Step 方法直接返回决策，在本文件 helper 里或直接通过 module const 访问资源），visualize 就能通过。

rubric_passed/rubric_total: 12/12
