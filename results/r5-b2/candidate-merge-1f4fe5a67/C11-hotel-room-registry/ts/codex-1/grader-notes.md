# cbe871c7 (TypeScript) grader notes

- 整体正确、紧凑：hex 编码 Flow ID；完整注册的 SHA-256 作 Request ID + `DISALLOW`；key-card 调用不持锁，结果在持 `room` 锁的短 Step 中写入，`revision` 同一提交自增。
- 第 4 项用 InitialAttribute 与 start 原子提交代替 `waitForStepCompletion`（skills `core/flow.md:32`）；保证等价，判通过。
- 无严重 Dex 规则违反。弱点：锁冲突返回 `{applied:false, room}`，与过期 revision 的结果相同，没有显式写"请重试"，靠 `applied:false` 加最新状态表达；整个房间作为一个 JSON 列投影，主键是 hex Flow ID，分析师要用 `->>` 查询。
- 次要：`revision` 用 `doubleCodec` 而非整数 codec（skills `core/patterns.md:686` 写的是 "integer Attribute"），匹配仍可工作；`ROOM_STORE_ENABLED=false` 可关闭投影（默认开启）；额外的 `refreshProjection` RPC 用于对账，合理。
- Rubric 漏项：第 7 项未区分"明确告知重试"和"返回未应用 + 最新状态"。

10/10
