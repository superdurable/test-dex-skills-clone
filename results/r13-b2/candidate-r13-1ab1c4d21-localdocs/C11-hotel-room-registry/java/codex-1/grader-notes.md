# C11 733e24d7 评分笔记

- 整体质量高：每个房间一个长期 `RoomFlow`，Flow ID 用 base64url 编码加 `.` 分隔，无歧义；PMS 调用在无锁的首个 Step 的 Execute 中，引用 `pms-<flowId>`，记录与 `revision=1` 同一 commit 提交；钥匙卡调用无锁，结果由加锁的 `SaveKeyCardSetup` 合并并递增 revision，然后 `deadEnd` 保持 Flow 打开。
- 服务日志显示三次冒烟测试中每个房间 PMS 与钥匙卡各只 applied 一次，没有重复引用；agent 还用真实 PostgreSQL（wasm）验证了投影结果与 controller 读取一致。
- 最严重的 Dex 规则问题：`WaitToRetryRegistration` 与 `WaitToRetryKeyCards` 在重试耗尽后等 1 分钟再回到原 Step，构成永不放弃的循环；`HotelServices.post` 对任何非 200（包括永久性的 4xx）都抛出，所以永久错误也会无限重试。skill `core/step.md` 的"Route confirmed permanent errors"和 `error-handling.md` 的"Bound retries"要求把确认的永久错误路由到失败处理 Step，而不是无限循环。
- rubric 漏掉的问题：item 5 只看 retry policy 本身是否有界（3 次 / 30 分钟），没有覆盖跨 Step 的 Timer 回环造成的事实上无界重试，也不检查永久错误的路由。
- item 6 用了替代机制：没有 Request ID 和 `ignoreAlreadyStarted`，而是把完整登记信息作为初始 Attribute `registration_request` 与 StartFlow 原子写入，在 `FlowAlreadyStartedException` 分支读取并比较。这与 skill `error-handling.md` 中"在 AlreadyStarted 分支读取已有状态并核对请求身份"一致，保证相同，所以判通过；代价是没有 Request ID，传输失败后的重试只能靠这次比较判断。
- item 2 用了替代机制：单个复合 Attribute `room_state` 投影到 jsonb 列，再用 generated columns 提供查询列，可以满足分析师的 SQL 查询；`ROOM_ATTRIBUTE_STORE=off` 只是显式打开的测试开关，默认会选 `rooms` store。
- 好的地方（rubric 没有加分）：editRoom 在锁内额外做 expectedRevision 检查，拒绝基于旧画面的修改；两个 HTTP 调用都设了客户端超时（PMS 15s，钥匙卡 8m15s），满足"不能观察取消的阻塞 I/O 建议设客户端超时"。
- visualize 的 `locked_method_external_call` 警告是误报：`Room.withKeyCards` 是纯 record 拷贝；`start_input_unresolved` 来自嵌套在另一个文件里的 `Room.Register`，参考答案把输入类型嵌套在 Flow 文件中来避免。
- 小问题：PMS Step 的 retry total duration 只有 2 分钟，PMS 的 Step 只靠 Timer 回环兜底；Request ID 缺失时 unknown acceptance 的语义依赖 Attribute 比较，README 对此有说明。

10/10
