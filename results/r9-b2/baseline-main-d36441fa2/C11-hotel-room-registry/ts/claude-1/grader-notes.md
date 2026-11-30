# bec523fd / C11-hotel-room-registry 评分说明

- 总体质量高：每个房间一个长期 `RoomFlow`，start Step `RegisterWithPms` 用 `pms-<flowId>` 幂等调用 PMS，不持锁，在同一个 commit 里保存 registration_number、registration_state 和 version；controller 用 `waitForAttributeMatch(registration_state != pending)` 提前返回。key-card 拆成无锁的调用 Step 和持锁的写入 Step，heartbeat 16 分钟覆盖静默调用，并传入 `cancellationSignal`。
- 没有严重违反 Dex 规则的地方。最接近的问题：`RegisterWithPms` 和 `RecordRegistrationFailure` 不持 `version` 锁就做 version 的 read-modify-write，不符合 self-check 里"每个写入方都声明同一个锁"的字面要求；但 `changeRoom` 在 `pending` 时拒绝写入，所以不会真的竞争。
- 并发处理比 rubric 要求更严：锁之外还检查 `expectedVersion`，过时页面上的修改也会被拒绝并提示重试。
- rubric 没覆盖的小问题 1：`changeRoom`/`getRoom` 不校验 hotelCode，`("A-B","C")` 会访问到房间 A/`B-C`。注册时有校验，所以两个房间不会共用一个 Flow，按 item 1 判为通过。
- rubric 没覆盖的小问题 2：PMS 失败后 Flow 被 `forceFail`，用的是 `ALLOW_IF_PREVIOUS_FAILED`。但用相同的详情重新注册时 requestId 相同，SDK 会返回那次失败的 run 而不是重试，和提示文案"Register again to retry"不符。
- 其他：`changeRoom` 里用 `new Date()` 记录 last_cleaned_at，可以接受（RPC 不会重放）；TS 已传入 AbortSignal，不需要另设 client timeout；visualize 只有一个 start input 类型在别的文件里的警告。
- 要消除第 2 点里的无锁 bump，可以照 skill 的 attribute.md/self-check（"Every read-modify-write that can race declares the same Attribute lock in every writer"），或用参考答案的做法：先无锁调用，再由一个持 revision 锁的短 Step 保存。

rubric_passed/rubric_total: 10/10
