# d5b51838 / C2-stock-transfer 评分说明

- 整体质量高：编译与 `dexcli visualize` 均通过（仅 2 个 `start_input_unresolved` warning，因 `TransferRequest` 定义在另一个文件）。CheckStock 只读检查，四个阶段各自一个 Step，每个阶段 1h `totalDuration` 并经 `onExecuteFailureProceedTo` 路由到对应的 Reverse* Step，reversal 1 天重试，用尽后进入 `MarkFailedReversalIncomplete` 并标记需人工处理。
- 没有发现 Dex 规则违规。所有外部调用都在 Execute 中；reference 只由 `transferId` 加阶段名组成，reversal 另加 `/reversal`，跨重试和 Worker 重启都稳定，且每个操作各不相同。
- 亮点（rubric 未覆盖）：reversal 会把失败的阶段本身也撤销，因为该阶段可能在超时前已生效；依靠 `reverse` 对未生效的 reference 不做任何事来保证安全。`RemoveFromSource` 遇到库存在检查后被改走的永久拒绝时直接 goTo reversal，而不是抛异常耗满 1h 重试。controller 在 start 时用 `addAttribute` 写入 IN_PROGRESS，所以刚启动就能读到状态；start 用整个请求的摘要作 `requestId` 加 `ignoreAlreadyStarted`，重试 start 也安全。
- 可商榷之处（不扣分）：检查后库存被改走的情况会标成 FAILED，不是 REFUSED，业务上说得通。Flow timeout 为 3 天，如果真的超时，status Attribute 会停在 IN_PROGRESS，不过 controller 同时返回 `describeFlow` 的状态，可以弥补。
- SDK 1.45.2 中 `StepOptions.onExecuteFailureProceedTo` 的 javadoc 写的是 recovery Step 收到 `null` 输入，而 skill `references/java/error-handling.md` 写的是收到原输入；参考答案也依赖原输入，因此按 skill 判定通过。建议核对这处文档冲突：如果实际是 null，本解答与参考答案的 reversal 都会 NPE。
- 没有失败项，因此不涉及需要指出的 skill 指导。
- 14/14
