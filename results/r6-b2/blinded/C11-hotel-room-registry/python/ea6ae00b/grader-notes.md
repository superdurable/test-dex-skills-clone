# C11 ea6ae00b 评分说明

- 整体质量高：每个房间一个 entity Flow。Flow ID 的分隔符 `.` 不在合法字符里，两个房间不会共用一个 Flow。第一个 Step 用 `flow_id` 作为幂等 reference 调 PMS，然后把 registration_number 和 `version` 在同一次 commit 写入。注册请求用 `wait_for_attribute_match(version > 0)` 提前返回。key-card 调用不持锁，超时 20min，retry 次数和总时长都显式写明，结果由单独的加锁 Step 写入。Request ID 加 `DISALLOW` 处理重复注册，RPC 用 `version` 锁，watch 用 revision 水位。objective 的 compile 和 visualize 都通过。
- 最严重的 Dex 规则问题：没有违规。有一个边缘竞态。`change_room` 不拒绝 `version == 0` 的房间。注册刚启动、第一个 Step 还没拿到 `version` 锁时，带 `expected_version=0` 的 RPC 可以先把 `version` 改成 1。这时 `register_room` 等到的 `version > 0` 并不证明 registration_number 已经保存，注册会返回一条没有编号的记录。reference 的做法是 RPC 在 revision 0 时拒绝。
- rubric 没覆盖、偏负面的地方：PMS 失败时走 `force_fail`。房间在 `DISALLOW` 下就永远不能重新注册了，而且没有补救路径。另外 visualize 报了 `lock_requirement_not_declared`（housekeeping_notes）。所有写入方其实都持有 `version` 锁，所以不是真问题；不过 Attribute 定义没有声明 `writes_require_lock`。
- rubric 没覆盖、偏正面的地方：`expected_version` 能拒绝从过期屏幕发起的修改。key-card 耗尽重试后写 `key_card_status=failed` 并推进 version，房间保持打开。`last_cleaned_at` 由 RPC 记录时间戳，skills 允许这样做。
- 怎样避免上面的竞态：按 skills `core/self-check.md` 和 entity-store 指南的要求，让每个 RPC 校验记录已保存（revision > 0）再写，确保等待的 Attribute 只在记录保存的那次 commit 首次满足条件。

rubric_passed/rubric_total: 10/10
