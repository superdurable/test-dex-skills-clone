# 7cf1c689 (Python) grader notes

- 整体质量高：每房间一个 `RoomFlow`，ID 段禁止 `~` 并与 `rowKey` 一致；各字段分别投影到有类型的列；key-card 调用不持锁，结果和失败分别在持 `revision` 锁的短 Step 中写入并自增。
- 第 4 项用 initial Attributes 与 start 原子提交代替 `wait_for_step_completion`（skills `core/flow.md:32`）；保证等价，判通过。
- 前台监视：先读，再 `wait_for_attribute_match(revision > seen)`，超时重挂，符合 revision watermark 模式。
- 无严重 Dex 规则违反。小瑕疵：注册详情不含"上次清洁时间"（只能通过 mark_cleaned 设置）；`change_room` 在 RPC 中用 `datetime.now()` 作为清洁时间，而不是设备提供的业务时间；`revision` 也被投影（可接受）。
- Rubric 漏项：第 4 项未明确 initial Attributes 方案是否可接受。

10/10
