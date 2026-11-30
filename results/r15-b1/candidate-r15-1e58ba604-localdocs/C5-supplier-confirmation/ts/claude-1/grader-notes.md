# bf563fbb / C5-supplier-confirmation 评分说明

- 整体质量：较好。单个等待 Step 用 `Wait.anyOf(confirmations, declines, cancellations, Timer 48h)`，确认优先靠同类 Channel 的声明顺序（定义 (b)）；fulfilment 在确认分支的 Execute 中按 `poNumber` 调用真实服务（services-log 只有一次 applied，无重复）；controller 以采购单号为 Flow ID，用 `getAttributes` 读结果，并处理 Flow 已关闭的 RPC 错误。
- 最严重的 Dex 规则问题：`AwaitSupplierAnswer.execute`（src/purchase-order-flow.ts:71-98）没有调用 `context.hasTimerFired()`，把“三个 Channel 都没有结果”当作 Timer 到期。运行上目前等价（AnyOf 只消费被选中的 Condition），但它依赖隐式推断，rubric 第 2 项明确判失败。
- 客观结果：compile pass；`dexcli visualize` 在 job.json 中为 `error`，`visualizeFiles` 为空、无诊断（workspace 无 node_modules），按要求未重跑，score.json 记为 fail。
- rubric 未覆盖的优点：RPC 在 statusAttr 已非 awaiting 时拒绝并返回当前状态；`StepOptions` 设了 method/heartbeat 超时和 `ExecuteFailure.proceedTo(RecordFulfilmentFailure)`，4xx 视为永久失败；Timer 带 conditionId 支持 `skipTimer`。
- rubric 未覆盖的问题：`HandOffToFulfilment` 未设置 retry policy 的总时长，暂时性失败可能按默认策略长时间重试，`executeFailure` 路由的触发时机不明确；状态在交接前就写成 confirmed，交接失败时仍为 confirmed（只在 `po-fulfilment-status` 记 failed），业务上可接受但需说明。
- `publishIfOpen` 读状态但不加锁，属于定义 (b)，并非窗口设计；声明顺序之外 execute 也先查 confirm，符合要求。
- 可避免失败的 skill 指导：dex-app-builder/references/typescript/primitives.md “Wait and Timer” 示例在 execute 中先 `if (context.hasTimerFired())`，再读 `channel.results(context)`；照做即可通过第 2 项。

12/13
