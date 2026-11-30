# b1a6a34c / C2-stock-transfer 评分说明

- 总体质量高：Java 编译和 `dexcli visualize` 都通过；四个 stage 各占一个 Step，每个 stage 1 小时 `totalDuration`，用 `onExecuteFailureProceedTo(BeginReversal)` 路由到 1 天重试的 `ReverseTransfer`；服务调用直接走 `DEX_TEST_SERVICES_URL`，没有自写替身。
- 引用设计正确：`transfer:<flowId>:<operation>` 加 `:reverse`，每个操作各不相同、跨重试稳定；回滚包含失败的那一 stage，覆盖了 timeout_after_apply。services-summary 显示没有重复应用，也没有一个业务键用了多个引用。
- 状态读取：`transfer-state` Attribute 区分 IN_PROGRESS/COMPLETED/REFUSED/FAILED，还带 stage、reason 和 reversal 确认；controller 用 transfer ID 作 Flow ID，配了 `IdReusePolicy.DISALLOW` 和 `requestId`，重复 start 时比对 `transfer-request`。
- 最严重的 Dex 规则问题（第 13 项失败）：`attemptTimeout`（TransferFlow.java:91-100）用 `Instant.now()` 对比 `getFirstAttemptAt() + budget`，把 HTTP 超时压到剩余预算。临近截止时它会提前切断正在跑的 attempt，把 Dex 重试预算仍允许的成功记成失败。skill 写明 Dex 只在 attempt 失败后才检查 total duration，从不打断正在运行的 attempt（dex-app-builder/SKILL.md:330）。照这条做，只用 RetryPolicy 的 `totalDuration` 加失败路由，就不会出这个问题。
- 本身属于结果等价的部分（记录，不扣分）：`remaining <= 0` 时直接抛错，锚点是 Dex 记录的首次尝试时间，不会移动截止时间。实际损害也有限：被切断的 stage 会进入回滚，回滚包含该 stage。但回滚 Step 自身被切断时，会落到 ReversalFailed（UNCONFIRMED）。
- rubric 没覆盖的点（扣分外）：`ReverseTransfer` 某个 undo 失败后会 `continue` 去做更早的 undo，重试时再补做，所以部分失败时回滚顺序不是严格倒序。最终状态正确，第 5 项仍判通过。用 heartbeat 位图跳过已确认的 undo 是不错的做法。
- rubric 没覆盖的点（扣分外）：查库存 1 小时都失败时进入 `StockCheckFailed`，状态记为 FAILED 而不是 REFUSED。prompt 没规定这种情况，处理合理。
- visualize 的 warning（`start_input_unresolved`、`transfer-request` 的 `unused_resource`）来自输入 record 放在另一个文件，以及 Attribute 只由 controller 使用，不影响正确性。

rubric_passed/rubric_total: 13/14
