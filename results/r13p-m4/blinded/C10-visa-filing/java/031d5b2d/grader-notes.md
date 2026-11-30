# C10-visa-filing / 031d5b2d 评分说明

- 总体质量较高：Java SDK 1.45.2，真实调用提供的 portal 和 notification 服务；提交用稳定 reference、5 次重试和 ExecuteFailure 恢复路由；轮询采用 WaitFor Timer 形态（Timer 在 WaitFor，查询在 Execute），重试耗尽后经 `ResumeSecurityPolling` 继续轮询；3 天 watchdog `CheckDeadline` 是独立的 durable Timer Step，与 `ApplySecurityCheck` 共享 `application-status` lock；14 天 Flow timeout + HANDLER policy，handler 记录 expired 后转到撤案和通知旅客的 Step；controller 用 `waitForAttributeMatch(revision > n)` 等变化。
- 最严重的 Dex 规则问题（item 10 fail）：`CheckDeadline` Execute 声明了 RPC `choosePickup` 也拿的 `application-status` lock，并在持锁期间调用 `services.securityCheck`（VisaApplicationFlow.java:333,345）。实际影响小（调用不到 1 秒、失败被捕获不触发重试，且此时 RPC 本就不可用），但违反 attribute.md「锁内只决定并提交，外部调用放到下一个无锁 Step」。
- rubric 未覆盖的同类问题：`SubmitApplication` 也持同一把锁跨 5 次重试调用 portal submit（:187-199），提交阶段的 pickup RPC 会得到 lock conflict 而不是业务答复；不计分，但同样违反上述 skill 规则。
- rubric 未覆盖的设计选择：check overdue 后轮询继续，之后的 approved/refused 仍可推进流程（README 明确说明为"历史标记"），业务上可接受，与 reference 的 forceFail 不同。
- 3 天截止时间 `checkDueAtEpochMillis` 在提交 Execute 中由 Worker 时钟算出并存入 Attribute，WaitFor 用它换算 Timer 时长；效果仍是提交时起算的 durable Timer，判 pass，但跨 Worker 时钟偏差会带来少量误差，更稳妥的是直接 `Timer.byDuration(3 days)`。
- 各 Step 额外用 `pastDeadline`（Worker 时钟对比 Flow start time）挡住 14 天后的推进，属冗余防护，主机制仍是 Flow timeout，不扣分。
- Java 阻塞 I/O 不响应取消，但 `HttpClient` 设了 8 s request timeout 和 5 s connect timeout，满足推荐。
- 通知和撤案带 `Idempotency-Key`，服务契约未声明去重，README 已说明可能重复通知；服务日志无重复 apply、无多 reference。
- 若遵循 skill `references/core/attribute.md` 第 47 行（RPC 也拿的锁不跨外部调用），把 deadline 时的状态查询移到无锁 Step 或去掉查询直接按已提交状态判定，即可通过 item 10。

rubric_passed/rubric_total: 10/11
