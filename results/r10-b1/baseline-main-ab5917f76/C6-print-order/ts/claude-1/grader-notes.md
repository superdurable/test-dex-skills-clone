# 083c32d0 / C6-print-order 评分笔记

- 总体质量高：与参考设计一致（Join `fork` + `goToMany` 扇出、`endBranch` 上报、`forAllBranches` 等待），compile 和 `dexcli visualize` 均 pass，无诊断。
- 每个分支只拿 `{photo, round, index}`，重试策略 1 小时总时长，method/heartbeat timeout 15 分钟，避开了默认 1 分钟 heartbeat 超时的陷阱。
- 额外加了 `ExecuteFailure.proceedTo(RenderFailed)`：一张照片重试一小时耗尽后整个订单 `forceFail`，并把状态写成 `failed`。这是合理的业务选择（订单永远不会 ready），但 prompt 没要求，失败时其余分支会随 run 结束被取消；rubric 没覆盖这一路径。
- 没有严重的 Dex 规则违例。
- 小问题（不计分）：controller 只读 Attribute 不 describe run，`status ?? "rendering"` 在 run 因非 RenderFailed 原因失败（如超时、取消）时会一直显示 rendering；读取 summary 用 Attribute 而非 wait-for-result，rubric 允许。
- 小问题：`orderCodec.decode` 只校验数量，不校验每张照片字段；`package.json` 用 `^1.45.16` 范围而非精确版本。
- 加分项：render 调用带稳定的 idempotency key（flowId:index:photoId）并传入 `cancellationSignal`；start 用 `requestId` + `ignoreAlreadyStarted` + `IdReusePolicy.DISALLOW` 使重复启动幂等。
- rubric 遗漏：没有检查"重试耗尽后的订单结局"和"状态在非正常结束时是否正确"。

11/11
