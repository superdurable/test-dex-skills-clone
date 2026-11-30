# C11 grader notes (run 5f59594f)

- 总体质量高：每个房间一个长期 `Room` Flow，Flow ID 用 `sha256(JSON [hotel_code, room_number])` 编码，无歧义；首个 Step `RegisterRoom` 在 `execute` 里用 `context.flow_id` 作为幂等 reference 调用 PMS，并在同一次 commit 写 `STATE` 与 `REVISION=1`；controller 等 `revision > 0` 后返回，符合 item 4 的同 commit 例外。
- 钥匙卡 Step 显式设置 10 分钟 method/heartbeat timeout 和 3 次、35 分钟的 retry；结果由 `RecordKeyCards` 在锁内写入并递增 revision，之后 `dead_end()` 保持 Flow 打开。
- 并发修改：RPC 锁 `STATE`/`REVISION`，再加 expected-revision 检查；锁冲突和过期版本都转成 TryAgain。屏幕刷新用 `wait_for_attribute_match(REVISION > seen)` 后再读。
- 最严重的 Dex 规则问题：无明显违规。`dexcli visualize` 的两个 `lock_requirement_not_declared` warning 来自首个 Step 不加锁写入，rubric 已列为可接受做法。
- rubric 没覆盖的弱点：所有业务字段放在一个对象 Attribute `state` 里，投影成 JSONB 列；`room_states` 的主键是哈希过的 `flow_id`，hotel_code/room_number 不是独立列，分析师只能用 `state->>'status'` 这类 JSONB 写法查询和按酒店聚合，可用性比按列投影差（skill `attribute.md` 的 row key template 和 column naming 能避免）。
- rubric 没覆盖的弱点：同时投影了 `revision`（可接受）；RPC 在记录未保存时用 `assert` 抛错而不是返回明确的拒绝；钥匙卡 retry 耗尽后没有失败路线（rubric 不要求）。
- 加分但 rubric 没覆盖：`republish_room` RPC 用于 Attribute Store 丢写后的对账，README 说明了丢写指标与对账方法，符合 skill 中 "Make important projections reconcilable from the Flow"。
- 工作区遗留 `.dex-test-data/`、`.dex-test.log`、`.dex-test.pid` 本地测试产物，属于整洁问题，不影响评分。
- 失败项：无，因此不需要对应的 skill 指引。

rubric_passed/rubric_total = 10/10
