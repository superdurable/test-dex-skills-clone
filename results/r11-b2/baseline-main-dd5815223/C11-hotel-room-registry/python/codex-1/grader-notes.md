# af461d56 / C11-hotel-room-registry 评分笔记

- 整体质量高：一个房间一个长期 `RoomFlow`，Flow ID 用 `~` 分隔且两段都经过不含 `~` 的正则校验；所有修改走 `update_room` RPC，持 `revision` lock 并做 expected-revision 检查；`revision` 由注册 Step、RPC 和两个 key-card 收尾 Step 同一 commit 递增；前台屏幕用 `wait_for_attribute_match(revision > last)` 后读 Attributes。
- 注册：`RegisterRoom` 不持任何 lock，在 Execute 里用 `pms:{flow_id}` 调 PMS，同一 commit 保存记录、registration number 和 `revision=1`；controller 等 `revision > 0`，满足 item 4 中“同一 commit 的其他 Attribute”条款。
- 去重：Request ID 是完整注册信息的 sha256，`IdReusePolicy.DISALLOW` + `ignore_already_started=True`；已核对 SDK 1.37.0 `flow_options.py`，只有相同 request ID 才返回已有 run，不同详情会抛 `FlowAlreadyStartedError` 并被转成拒绝。
- 投影：8 个 Attribute 全部 `sync_to_attribute_store=True`，StartFlow 用 `config_override` 选 `room_states`，附 `attribute-store.yaml` 和 `schema.sql`。
- 最严重的 Dex 规则问题：无硬性违规。风险点是 `ProvisionKeyCards` 的 method/heartbeat timeout 只有 5 分钟，而需求说“几分钟”；对 180 秒的 fake 足够，但真实服务若超过 5 分钟就会被误判失败，余量偏薄（参考答案用 15 分钟）。worker CLI 还把 key-card delay 限制在 300 秒以下来迁就这个超时，属于让 fake 去适配 timeout。
- 调用都是 async，取消可传入 `await`，无需另设 client timeout；但 fake 本身没有 client timeout 参数，真实实现时应补上（skill dex-app-builder SKILL.md “Silent calls need a higher heartbeat timeout”）。
- rubric 未覆盖的优点：key-card 重试耗尽后走 `MarkKeyCardsFailed` 记录失败并保持房间可改；`RegisterRoom` 校验输入与 Flow ID 一致；RPC 在没有实际变化时不递增 revision，避免屏幕无意义刷新。
- rubric 未覆盖的小问题：`set_key_card_outcome` 用 `assert` 处理理论上不可能的空记录；`RegisterRoom` 输入不一致时抛 `ValueError` 会走默认重试而非直接失败，影响很小。
- 若按 skill 中“set it above the longest interval without a heartbeat ... with a margin”给出更大余量（如 15 分钟），可消除上述超时风险。

rubric_passed/rubric_total: 10/10
