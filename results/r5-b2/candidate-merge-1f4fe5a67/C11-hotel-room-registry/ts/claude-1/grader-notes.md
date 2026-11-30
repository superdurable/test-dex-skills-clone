# 429a6d86 (TypeScript) grader notes

- 整体功能正确：ID 仅限字母数字；各字段分别投影；注册去重、冲突拒绝、revision watermark 监视都正确。
- 第 4 项用 InitialAttribute 与 start 原子提交代替 `waitForStepCompletion`（skills `core/flow.md:32`）；保证等价，判通过。
- 最严重的 Dex 规则问题（rubric 未计分）：`SetUpKeyCards` 在长达数分钟的供应商调用期间持有 `revision` 的 Execute 锁（`src/room-flow.ts:63`），每次尝试最多 15 分钟、最多 10 次。期间所有前台修改都会收到锁冲突，房间注册后数分钟内无法修改。违反 skills `dex-app-builder/references/core/attribute.md:48`（"Do not hold a lock across a long wait; commit the locked change in a short following Step"）和 `core/patterns.md:328`。业务上更改不会丢失，会告知重试，所以第 5、7 项仍判通过。
- 次要：`revision` 用 `doubleCodec` 而非整数 codec（skills `core/patterns.md:686` 写的是 "integer Attribute"）；number 操作数编码为 double，匹配可正常工作。`changeRoom` 在 RPC 中用 `new Date()` 补清洁时间。
- Rubric 漏项：第 5 或第 7 项应明确要求供应商调用期间不持有房间锁（参考答案 SOURCES.md 已说明此意图）。

10/10
