# 0c9604b9 / C5-supplier-confirmation 评分笔记

- 总体：结构清晰的 deferred-choice 设计。一个 `AwaitSupplierAnswer` 用 `Wait.anyOf(Timer 48h, confirmations, declines, cancellations)` 做竞争；RPC 只往 Channel 发 note，并读 `outcome` Attribute 拒绝迟到的调用；确认分支在 `HandOffToFulfilment.execute` 里调用真实的 fulfilment 服务，并用 PO 号作稳定引用；三种结局都用 `gracefulComplete` 结束，同时写 `outcome` Attribute。controller 的 start、RPC 和状态读取都正确。
- 最严重的 Dex 规则问题：`AwaitSupplierAnswer.execute`（src/purchase-order-flow.ts:58-81）没有调用 `context.hasTimerFired()`。它依次查完 confirm、decline 和 cancel 的结果，剩下的情况就当作 "supplier-timeout"，等于从"没有结果"推断 Timer 已到。rubric 第 2 项明确判这种写法 fail。
- 客观检查：typecheck pass。`dexcli visualize` 不通过：harness 记录为 error。我在 scratchpad 里装好 typescript 后重跑（没有改动 workspace），得到阻塞诊断 `v2_indexed_attribute`：indexed Attribute "outcome"（line 28）缺少 `dex:indexed-attribute` directive。rubric 不考查这一点，但它是 FDG 2.0 的硬错误。
- rubric 没有覆盖的地方：Timer 时长可以用环境变量 `PO_ANSWER_DEADLINE_SECONDS` 覆盖，这只是测试用的配置，不从时钟算，记录在此，不扣分。`HandOffToFulfilment` 设了 `ExecuteFailure.proceedTo(RecordFulfilmentFailure)`，失败时把 `fulfilmentStatus` 记成 failed，结局仍是 confirmed，属于合理的失败路由（默认 4 小时重试预算）。fulfilment 请求带了 idempotency-key header，服务日志显示只 applied 一次。
- controller 遇到 `RpcLockConflictError` 时最多重试 5 次，用 `e.constructor.name` 判断错误类型，写法比较脆弱，但不影响评分。
- 第 2 项本可以避免：skills 里 Timer 竞争的规则要求在 Execute 中先检查 `hasTimerFired`，再判断哪个 Condition 有结果；参考答案（reference/ts:47）就是这样写的。visualize 的错误同样可以避免：按 skills 和 FDG 2.0 的要求，给 indexed Attribute 加上 `dex:indexed-attribute` directive。

rubric_passed/rubric_total: 12/13
