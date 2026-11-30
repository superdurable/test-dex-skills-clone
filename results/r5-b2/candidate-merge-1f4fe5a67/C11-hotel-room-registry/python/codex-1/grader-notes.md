# b51bc5fe (Python) grader notes

- 整体正确：Flow ID 用 hex 编码两段，无歧义；Request ID 覆盖完整注册；冲突时比对保留的 `ORIGINAL` Attribute 再拒绝（也处理了去重窗口过期的情况）。
- 第 4 项用 initial Attributes 与 start 原子提交代替 `wait_for_step_completion`（skills `core/flow.md:32`）；保证等价，判通过。
- key-card 调用不持锁，结果在持 `REVISION` 锁的 `RecordKeyCards` 中写入并自增；`KeepRoomOpen` 等待永不发布的 Channel 保持 Flow 打开。无 key-card 失败路由（重试耗尽 Flow 失败），rubric 不要求。
- 无严重 Dex 规则违反。弱点：整个房间作为一个 JSON Attribute 投影到 jsonb 列，主键是 hex Flow ID，分析师需用 `->>` 查询；`project_to_postgres` / `DEX_DEMO_NO_PROJECTION` 开关可关闭投影（默认开启）。
- Rubric 漏项：第 2 项未说明单一 JSON 列投影是否可接受。

10/10
