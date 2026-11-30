# 442a61b7 / C11-hotel-room-registry 评分说明

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID 分量有字符校验；PMS 调用放在不加锁的 `ObtainRegistrationNumber`，再由加 `version` 锁的短 Step `RecordRegistration` 同一次 commit 写编号、`registrationState` 和 `version`；key-card Step 的 heartbeat 11 分钟、method 10 分钟都覆盖 8 分钟调用，并传入 `context.cancellationSignal`；start 用完整详情 hash 当 Request ID，RPC 加锁、冲突提示重试，revision 等待都正确。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（24 个 error）。17 个 `dynamic_resource_access`：所有 Attribute 声明在 `src/model.ts`，Flow 文件 `src/room-flow.ts` 只是 import 使用；7 个 `hidden_dex_decision`：`changeRoom` 通过局部闭包 `refuse` 返回 RPCResult，而不是直接返回对象字面量。运行行为不受影响，但 FDG 无法分析。
- 次要问题：`startRoomFlow` 在服务器没有 Attribute Store 时只打 warning 就不带 store 启动（`src/app.ts:146-152`）。Flow 的 store 配置在 start 时固定，生产误配会让房间永久不进 `room_states`。默认应当报错，现在要设 `ROOM_ATTRIBUTE_STORE_REQUIRED=1` 才报错。
- 未显式设 `idReusePolicy: DISALLOW`（rubric 接受默认值；skill 示例是显式设置）。
- 注册等待 30 秒超时返回 202 并提示重发同样请求，配合 Request ID 可以安全重试，处理合理。
- rubric 没覆盖的好处：有可选 `expectedVersion` 防止旧画面覆盖、RPC 的 Idempotency-Key 映射到 RPC requestId、key-card 重试耗尽后转到 `RecordKeyCardFailure` 并递增 revision。
- rubric 没覆盖的坏处：visualize 失败不扣分；store 缺失时的静默降级不扣分。
- 可避免失败的 skill 指引：`dex-app-builder/references/fdg-authoring.md` 要求在 Flow 文件内声明资源，RPC 直接返回 RPCResult 字面量；`typescript/error-handling.md` 的 StartFlow 示例显式写 `IdReusePolicy.DISALLOW`。
- 服务日志：PMS 和 key-card 各调用 1 次，没有重复应用，也没有多个 reference。

rubric: 10/10
