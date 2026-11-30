# be7a770d / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个 `RoomFlow`，Flow ID `room.<hotel>.<room>` 加字符集校验（不含 `.`），所以 ID 不会撞；PMS 调用在不加锁的 `ObtainRegistrationNumber` 里，reference 用 Flow ID；`RecordRegistration` 加 `version` 锁，把编号和 `registration_status` 在一次 commit 里写入；controller 用 `waitForAttributeMatch(registrationStatus != pending)` 提前返回；钥匙卡 Step 的 heartbeat 超时（16 min）覆盖 method 超时（15 min），并传了 `cancellationSignal`。
- Request ID 由全部注册字段的 hash 得到，配合 `ignoreAlreadyStarted` + `DISALLOW`；所有写入方都在同一把 `version` 锁下递增 revision；屏幕刷新用 `version > lastSeen` 等待后再读。10 项全部通过。
- 没有发现严重的 Dex 规则违反。RPC 里用 `new Date()` 记 `last_cleaned_at`，skill 允许读时钟来记时间戳，所以不算违反。
- 客观检查 compile=fail（visualize 因此 skipped）。很可能的原因（推断，未重跑）：`package.json` 写的是 `@types/node: ^25.0.0`，`package-lock.json` 锁的却是 `26.6.11`，`npm ci` 会因为两者不一致直接失败。这属于交付打包问题，不是 Dex 设计问题；rubric 不检查这一点。
- rubric 没覆盖的风险：`sql/room_states.sql` 把 string Attribute `last_cleaned_at` 建成 `timestamptz` 列；参考答案说明 server 会把 string 映射成字符列，类型不一致可能让投影写入失败（README 说本地验证过，但无法确认）。
- rubric 没覆盖的优点：PMS 和钥匙卡重试耗尽后都有失败路由（`MarkRegistrationFailed` / `MarkKeyCardsFailed`），而且都会递增 revision；RPC 里还有 expectedVersion 检查，能拒绝在过期屏幕上做的修改。
- 小问题：`watchRoom` 在房间不存在时每 250 ms 轮询一次，只用来等房间出现，不影响 item 8；`registerRoom` 的等待超时是 30 s，比 PMS 最长 3 分钟的重试预算短，超时会把错误抛给调用方。
- 可避免 compile 失败的做法：每次改依赖后重新生成 lockfile，再按 skill 的本地验证步骤用 `npm ci && tsc --noEmit` 检查一遍。
- 10/10
