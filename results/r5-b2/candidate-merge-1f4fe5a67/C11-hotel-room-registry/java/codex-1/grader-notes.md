# 03115df6 (Java) grader notes

- 整体正确、简洁：Flow ID 用长度前缀编码后取哈希，无歧义；注册 Request ID 覆盖全部字段 + `DISALLOW`，冲突时再比对保存的 `registration` Attribute 后拒绝。
- 第 4 项用 initial Attributes 与 start 原子提交代替 `waitForStepCompletion`（skills `core/flow.md:32`），`startFlow` 返回即已保存；保证等价，判通过。
- key-card 调用不持锁，结果在 `RecordKeyCards` 中持 `revision` 锁写入并自增；Flow 用 `deadEnd` 保持打开。没有 key-card 失败路由（重试耗尽 Flow 失败），rubric 不要求。
- 无严重 Dex 规则违反。弱点：整个房间作为一个 JSON Attribute 投影到 jsonb 列，表主键是哈希 Flow ID，分析师需用 `->>` 查询，SQL 体验较差但满足需求。
- `changeRoom` 每次替换全部可编辑字段，依赖调用方先读后写 + expectedRevision，设计可接受。
- Rubric 漏项：第 2 项未说明"单一 JSON 列投影"是否可接受；建议明确。

10/10
