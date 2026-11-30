# 4596ed3d / C2-stock-transfer 评分笔记

- 整体质量高：库存检查、四个阶段各自独立 Step、1 小时重试加 `ExecuteFailure.proceedTo(BeginReversal)`、按逆序撤销（包含可能已生效的失败阶段，`reverse` 对未生效的引用为 no-op）、24 小时撤销预算、`flowId:stage` 与 `:reverse` 稳定引用、四态 `transferState` Attribute、Controller 用 `startFlow` + `getAttributes` 读同一 Flow ID，均正确。compile 与 visualize 均 pass。
- 最严重的 Dex 规则问题（第 13 项失败）：`src/transfer-flow.ts:43-58` 的 `warehouseSignal` 自己计算预算守卫。"到期后不再发起新尝试"那部分锚定在 `context.firstAttemptAt`，属于结果等价；但它还用 `AbortSignal.timeout(remaining)` 在预算到点时中断正在运行的尝试，并在调用成功后 `signal.throwIfAborted()`，把预算到点后才完成的成功当作失败丢掉。仓库可能已经执行了变更，却被判为失败并触发撤销。撤销 Step（250-258 行）也一样：撤销已成功却会被标成 `reversal: "incomplete"`。
- 按 rubric 时钟判定规则，"切断进行中的尝试或把超时后完成的成功记为失败"明确判 fail。
- 如果遵循 skill `references/core/step.md` "Time bounds" 一节——"The total duration counts from the first attempt, so the Step computes no deadline or budget guard of its own"，以及"Retry total duration ... Checked after an attempt fails"——就不会出现这个问题；单次尝试的上限交给 `executeMethodTimeoutMs`（已设置 15s/45s）和 `context.cancellationSignal` 即可。
- rubric 没覆盖、做得好的地方：库存检查耗尽重试时走 `RecordStockCheckFailure` 标 failed 而不是悬空；撤销预算耗尽走 `RecordIncompleteReversal`，员工能看到撤销未完成；`startFlow` 用输入哈希作 `requestId` 并 `ignoreAlreadyStarted`，重复启动安全；状态里带 `failedStage`，便于排查。
- rubric 没覆盖、值得注意的地方：`BeginReversal` 依赖"进入下一 Step 前先写好下一阶段名"这个约定来推断失败阶段，正确但耦合较紧；库存检查也传了引用，无害。
- 13/14
