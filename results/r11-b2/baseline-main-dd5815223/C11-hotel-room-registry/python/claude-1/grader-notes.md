# C11-hotel-room-registry / 90e0e9c4 评分笔记

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID `room~hotel~room`，register 时拒绝含 `~` 和 `/` 的标识；所有房间状态都写成 Attribute 并投影到 `room_states`；start 时用 `config_override=FlowConfig(attribute_store_names=["rooms"])` 选中 store，`attribute-store.yaml` 和 `schema.sql` 也都给了。
- Register：`RegisterRoom` 不持锁，在 `execute` 里用 `context.flow_id` 作 reference 调 PMS，把记录、`registration_number` 和 `version=1` 放在同一次 commit 里写入，然后进入 `SetUpKeyCards`；controller 用 `wait_for_attribute_match(version > 0)` 等待，符合第 4 项的同一 commit 规则。
- 幂等启动和 skill `python/error-handling.md` 的写法完全一致（详情 hash 作 `request_id`、`ignore_already_started=True`、`DISALLOW`，`FlowAlreadyStartedError` 转为拒绝）。
- 并发：`update_room` 持 `version` lock，并检查 `expected_version`；lock conflict 做有界退避重试，之后提示 try again；过期版本同样提示 try again。屏幕刷新用 `version > last seen` 的 Attribute match。
- 最严重的 Dex 规则问题：没有违规。小瑕疵：`RegisterRoom` 不持锁就写了 `status`、`rate_class`、`housekeeping_notes`、`version`，而 RPC 写这些 Attribute 时持 `version` lock，所以 `dexcli visualize` 报了 4 条 `lock_requirement_not_declared` warning。因为 RPC 在 `version==0` 时直接拒绝、不写任何东西，所以不会丢更新；rubric 的可接受方案也明确允许这种写法。
- key-card Step：heartbeat 和 method timeout 都是 20 分钟，比"几分钟"的静默调用长；用 async 调用，可以感知取消；还多了一条 `on_execute_failure_proceed_to(RecordKeycardFailure)` 失败路径（rubric 不要求，属于加分设计）。
- rubric 没覆盖的点：`update_room` 用 `datetime.now()` 写 `last_cleaned`，因为 Dex 不重放 handler，这是可以的；`update`/`get` 路径不校验标识，但非法标识组成的 Flow ID 永远不会被注册，所以没有影响。RPC 重试复用同一个 `request_id`，会不会命中 refusal 的重放记录取决于 Server 语义，rubric 没有检查。
- 没有失败项，不需要指出哪条 skill 指引能避免失败；如果按 `writes_require_lock` 的提示声明锁要求，可以消除 visualize warning。

rubric_passed/rubric_total = 10/10
