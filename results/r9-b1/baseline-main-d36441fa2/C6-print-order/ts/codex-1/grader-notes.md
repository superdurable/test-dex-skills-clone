# C6-print-order / 29a8c26e 评分笔记

- 总体质量：很高。设计与参考同构（Join fork + goToMany 每张照片一个 `RenderPhoto` 分支，`endBranch` 上报结果，`PackOrder` 用 `forAllBranches` 等待并以 `gracefulComplete` 完成），compile 和 `dexcli visualize` 均通过，并有本地端到端验证日志（`.dex-local/cli-get.log` 显示 ready + packingSummary）。
- 加分点：用 `ExecuteFailure.proceedTo(RecordRenderFailure)` 让耗尽重试的照片也通过同一个 Join 报告，避免一张失败的照片让整单永远挂起；`PackOrder` 校验每个 lineNumber 恰好出现一次；启动用稳定 `requestId` + `ignoreAlreadyStarted` 做幂等；渲染调用带基于 `context.runId` 的 idempotencyKey 并响应 `cancellationSignal`；1 小时重试预算加 8 分钟方法超时和 9 分钟 heartbeat，避开默认 1 分钟 heartbeat 的陷阱。
- 最严重的 Dex 规则问题：无。小瑕疵：Flow ID 用 `sha256(orderId)`，运维在 Dex Web 中不易按订单号直接找到 Flow；heartbeat 超时（9 分钟）大于方法超时（8 分钟），heartbeat 实际不起作用但无害；`PackOrder` 的防御性 `throw` 在不可能发生的情况下会消耗默认重试而不是明确失败。
- 超出需求：重试耗尽时将状态写成 `failed` 并 `forceFail`，需求没有规定这一路径，属合理补充，README 已写明假设。
- Rubric 遗漏：未考察"一张照片重试耗尽后整单如何收尾"（不处理会让等待 Step 永久阻塞），本解答处理得好；也未考察 heartbeat 超时与几分钟级渲染的匹配，本解答正确设置。
- 无失败项，因此无需引用 skill 指导来避免失败。

11/11
