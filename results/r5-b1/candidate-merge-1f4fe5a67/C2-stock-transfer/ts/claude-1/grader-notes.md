# 37193cdb (TypeScript) grader notes

- 整体质量高，最接近参考答案：四个阶段独立 Step、1 小时重试、`ExecuteFailure.proceedTo(ReverseTransfer)`，单个补偿 Step 逆序调用四个按原引用、未执行即 no-op 的 undo，1 天重试后 `forceFail`。
- 引用 `<flowId>:<stage>` 与 `<flowId>:undo-<stage>` 稳定、互不相同；状态 Attribute 带 keyword 索引，另有 stage/detail/reversal-state。
- 额外增加了补偿 1 天仍失败后的人工"Retry reversal" Action（Channel + RPC，带 Attribute 锁和条件），以及 `getDexDisplay`/`getDexSummary` 只读 RPC；prompt 没有要求，但设计正确，没有引入 WaitFor 外部调用。
- 补偿失败后状态为 failed 但 Flow 仍在等待操作员，这一点在 README 中说明。
- 没有发现 Dex 规则违规。无失败项，无需归因。

14/14
