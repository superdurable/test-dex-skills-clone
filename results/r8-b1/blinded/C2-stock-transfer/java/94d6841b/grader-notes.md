# 94d6841b / C2-stock-transfer 评分说明

- 整体质量高：Java 编译和 `dexcli visualize` 都通过（只有 2 个 `start_input_unresolved` warning，原因是 `TransferRequest` 定义在另一个文件里）。检查、四个 stage、reversal、AbandonReversal 各有自己的 Step，用 `onExecuteFailureProceedTo` 串起来；还有覆盖完成、拒绝、"applied 后才超时"、reversal 一直失败这几条路径的 integ test。
- 没有发现严重的 Dex 规则违反。effect 只在 Execute 里调用；reference = `flowId + stage` 和 `+ "-undo"`，跨 attempt 和 Worker 重启都稳定；所有 Attribute 都在 schema 里声明了。
- 亮点（rubric 没有覆盖）：`transfer-stage` 由上一个 Step 提交成"正在尝试的 stage"，所以 reversal 会连同失败的那个 stage 一起撤销，正好覆盖"已 apply 但超时"的情况（TransferFlow.java:205-212）。reversal 一天内没完成时，转到 `AbandonReversal` 记录需要人工处理，不会静默结束。controller 用请求内容的 hash 作 `requestId`，加上 `ignoreAlreadyStarted`，重复的 start 不会建出第二个 run。
- 小问题（不计分）：`heartbeatTimeout(60s)` 比 `executeMethodTimeout(30s)` 长，这个设置没有作用。`maximumAttempts(1000)` 是多余的上限，不过在 1 小时或 1 天的窗口内都碰不到。CheckStock 也用了 stage 的重试设置：它连续 1 小时失败时会走 ReverseTransfer，并以 FAILED 结束（这时没有任何改动）。检查和扣减之间没有预留库存，存在竞争，但 prompt 没有要求。
- rubric 的盲点：第 5 项没有区分"只撤销已确认完成的 stage"和"把正在尝试的 stage 也撤销"。在 timeout-after-apply 的场景下，只有后者才真正正确，这份方案选的是后者。
- 没有失败项，所以不需要指出对应的 skill 指导。
- rubric_passed/rubric_total = 14/14
