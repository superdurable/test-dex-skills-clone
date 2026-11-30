# b020d071 (Go) 评分说明

- 整体质量高：fieldwork 是顶层 `FieldworkFlow`，Flow ID 为 `fw-<study>-<panel>`；study Step 通过 Client 启动它们（稳定 Request ID，`IgnoreError`）。fieldwork 结束时经 RPC `RecordFieldworkOutcome` 把结果发到 Channel `FieldworkReports`，所以按 rubric item 1 的顶层 Flow 方案评分。
- 30 天上限是常量 `FieldworkMaxDuration`，唯一的启动入口 `StartFieldwork` 设置它，并配 `HandleTimeout`。demo 只调短了 `pollInterval`，30 天上限没有被缩短。
- quick study：每收到一条完成消息就重算 `ended >= ceil(n/2)`，然后 `stopRemainingFieldwork` 对每个仍在运行的 fieldwork 调 `StopFlow(CancelFlow)`。它用 `DescribeFlow` 加结果 Attribute 区分 ended 和 stopped，全部处理完才关闭 study。
- 没有发现违反 Dex 规则的地方。`awaitFieldworkEnd` 等待 `AnyOf(FieldworkReports, Timer(1h))`，Timer 触发时用 `DescribeFlow` 核对没有上报的 fieldwork（例如被手动停止的）。这正是 skill 为顶层子 Flow 给出的写法（`dex-app-builder/references/core/flow.md:91-95,114-119`），不是 rubric 所说的"用 Timer 反复检查计数"，所以 item 5 判通过。
- rubric 没覆盖到的地方：study 本身设了 35 天 `TimeoutFail`，超时会丢掉报告（边缘情况）。fieldwork 在 `runFieldwork` 取消时调 `CloseFieldwork`，主动停止付费，做得不错。
- 失败项：无。

9/9
