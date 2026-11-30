# C11 314defe8 评分说明

- 整体质量较高：一房一 Flow，Flow ID `room~{hotel}~{room}` 且 controller 禁止 `~`/`/`，Request ID 覆盖全部登记字段 + `ignore_already_started` + `DISALLOW`，`version` 在所有写入里同锁同提交递增，屏幕用 `greater_than(seen)` 等待后再读；compile 与 visualize 均通过，无诊断。
- 最严重的 Dex 规则问题（item 4 失败）：`SaveRoomRecord`（hotel/room_flow.py:93,99）在持有 `VERSION.lock()` 时调用物业管理系统，而 `change_room` RPC 也拿这把锁；调用和最多 5 次重试期间所有前台修改都会拿到 lock conflict。正确做法是先在无锁 Step 里拿登记号，再由一个短的加锁 Step 保存记录。
- 遵循 skill `dex-app-builder/SKILL.md` 的 "No external call under a lock that an RPC takes"（以及 `references/core/attribute.md:48`、`self-check.md:35`）即可避免此失败。
- rubric 未覆盖的优点：key-card 重试耗尽后转 `RecordKeyCardFailure` 记录错误并递增 `version`，房间保持开放；RPC 内有 `expected_version` 检查，可拒绝基于旧屏幕的修改；`SetUpKeyCards` 设了 `StepDurability.SYNC` 与 1 小时重试总时长。
- rubric 未覆盖的不足：key-card 调用是同步 Python 调用，无法观察取消，fake 也没有 client timeout（推荐项，不计分）；`mark_cleaned` 在 RPC 里用 `datetime.now`，最后清洁时间来自服务器时钟而非设备上报的业务时间（不计分）；登记请求和 key-card 请求都用 Flow ID 本身作 reference（不同系统，可接受）。
- controller 遇到 lock conflict 会自动短暂重试 4 次再报 "try again"，由于有 `expected_version` 检查不会静默覆盖，判为通过。
- rubric_passed/rubric_total: 9/10
