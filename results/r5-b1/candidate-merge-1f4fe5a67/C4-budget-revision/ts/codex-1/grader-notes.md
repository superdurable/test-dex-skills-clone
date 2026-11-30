# 9727a018 (TypeScript) grader notes

- 整体质量高，与参考答案同构：一个 token、纯 handoff、三个独立 stage Step（`maximumAttempts: 2`），handoff 和每个 stage 都路由到 `RecordFailure` 释放 token，withdrawn 在 compute 同一个 Execute 内释放并 `deadEnd`，`finished.forN` join。
- visualize 警告 `unreachable_step: RecordFailure`：原因是 `ExecuteFailure.proceedTo(RecordFailure)` 写在共享 helper `opts()` 里，分析器看不到这条边（参考答案 SOURCES.md 记录了同样的分析器限制）。运行时路由是正确的，不影响评分；这是 `dexcli visualize` 分析器的局限（sdk-or-tool-bug 类，不是失败项）。
- 没有发现 Dex 规则违规。
- rubric 未覆盖的弱点：代码极度压缩（单行类、单行方法），可读性差；fake 服务是模块级常量，没有注入；"spreadsheet" 用 `balance` Attribute 模拟。
- 无失败项。

14/14
