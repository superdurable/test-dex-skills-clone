# C11-hotel-room-registry / 5872684b 评分笔记

- 整体质量高：设计与参考答案基本一致。`RegisterWithPms` 不持锁调用 PMS（reference=Flow ID），`SaveRegistration` 在 `version` 锁下一次提交整条记录、`registration_number` 和 `version=1`，controller 用 `wait_for_attribute_match(version > 0)` 提前返回。
- 启动身份：Flow ID 由 hotel/room 派生，Request ID 是完整注册信息的 hash，`ignore_already_started=True` 加 `DISALLOW`；Request ID 不同时 `FlowAlreadyStartedError` 被转成 `RoomConflictError`。语义已在 SDK `flow_options.py` 核对。
- Flow ID 唯一性：hotel 只允许字母数字，room 可含 `-`。server 的 rowKey 匹配是 lazy 的、最后一个 placeholder 吃掉剩余部分（`row_key.rs match_flow_id`），所以投影拆分也正确。
- 并发：`change_room` 持 `version` 锁，并对 `expected_version` 做 CAS；锁冲突时 controller 有限重试后报 "try again"，stale 时直接报 "try again"，没有丢失更新。`RecordKeyCards` 在同一把锁下自增 version，屏幕不会停在旧状态。
- 长调用：key-card Step 的 heartbeat 和 method timeout 都是 15 分钟，覆盖"几分钟"；async Python 可以被取消。fake 是 async，没有阻塞 I/O，不需要客户端超时。
- 最严重的 Dex 规则问题：无。
- 小问题（不计分）：没有 pyproject/requirements，依赖版本没有固定；`change_room` 用 `datetime.now()` 写 `last_cleaned_at`，在 RPC 里可以接受；锁冲突时 controller 自动重试，略微偏离"告诉用户重试"的字面意思，但有 CAS 保护，不会丢更新；`RETIRE` Channel 预留了，但从未发布。
- rubric 没覆盖的优点：用 CAS 拒绝基于旧画面的修改；附带 `check_concurrency.py` 做了 15 路并发验证。
- 各项都已通过，不需要对照 skill 指引补救。

10/10
