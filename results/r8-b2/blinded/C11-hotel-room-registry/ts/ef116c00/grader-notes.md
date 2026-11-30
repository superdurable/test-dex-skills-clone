# C11 ef116c00 评分笔记

- 整体质量高：一个房间一个 `RoomFlow`，Flow ID `room~<hotel>~<room>` 且 controller 拒绝含 `~` 的标识；PMS 调用放在不加锁的 `RequestRegistrationNumber`，由短的加锁 Step `StoreRegistration` 在同一 commit 写入登记号、记录和 `version=1`，controller 用 `waitForAttributeMatch(version >= 1)` 提前返回，与参考设计等价。
- 钥匙卡 Step 不持锁、20 分钟 method/heartbeat timeout、传入 `cancellationSignal`，结果由加锁的 `StoreKeyCards` 写入并递增 `version`；重试耗尽走 `RecordKeyCardFailure`，房间保持打开。
- 并发修改：RPC 持 `version` 锁并校验 `expectedVersion`，锁冲突和过期版本都报 try again；前台刷新用 `version > seen` 水位线。
- 最严重的问题（rubric 未覆盖）：`RequestRegistrationNumber` 显式设置 `maximumAttempts: 10, totalDurationMs: 5min` 却没有 Execute failure route（flow.ts:105）。PMS 中断超过 5 分钟时 Flow 按默认失败，而 `IdReusePolicy.DISALLOW` 让该房间永远无法再登记；controller 等待也只会返回 try-again 或抛出 Flow 不活跃错误。遵循 skill `core/step.md`「After Execute retries are exhausted: fail the Flow (default), or proceed to a registered recovery Step」以及 Manual recovery 模式即可避免：保持默认重试，或给它一个失败路由。
- 小问题：`changeRoom`/`getRoom`/`watchRoom` 不像 `registerRoom` 那样 trim 标识，输入带空格时会找不到房间；`watchRoom` 在房间不存在时以 500ms 轮询等待（仅限未登记阶段，可接受）。
- `status` 用 `(typeof ROOM_STATUSES)[number]` 作类型，`dexcli visualize` 给出 `start_input_unresolved` 警告；参考答案注明改用显式字符串 union 可消除。
- `version` 也被投影到 `room_states`（可接受的替代方案）。
- rubric 未检查注册首 Step 的重试预算与失败后能否重新登记，这是本解答唯一真实的生产风险。

10/10
