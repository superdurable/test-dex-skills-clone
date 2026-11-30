# 49a59b0a C10-visa-filing 评分笔记

- 总体质量高：所有调用都走提供的 portal/notifications 服务，submit 用 Flow ID 作 reference，services-summary 无重复 apply、无多 reference；compile 与 visualize 均通过。
- 未发现严重 Dex 规则违规。WaitFor 只用 Timer 和 Attribute 读取；RPC 共享的 `revision` lock 只被不做外部调用的短 commit Step 持有。
- 第 7 项未用 Channel：`selectPickup` RPC 在锁内记录 slot 并以 StepMovement 进入 `CompletePickup`。技能说明 DeadEnd 后 Flow 保持运行、RPC 可推动它，因此等价通过。
- 第 4 项：3 天看门狗是一次性持久 Timer，deadline 在提交时存入 `check-deadline` Attribute（技能允许把业务比较用的 deadline 存在 Attribute）。但标记 overdue 后轮询继续，之后仍可能变为 approved；参考答案在 overdue 时 ForceFail。rubric 没有对此打分，属于业务解读差异。
- rubric 未覆盖的问题：默认 60s 的 WaitFor Timer 轮询每轮产生两个 Step execution（Poll + ApplySecurityResult，即使状态没变），overdue 后还会持续到 14 天，历史可达数万条。技能 polling-and-timers 指出 Timer 形状“每轮记入 history、较重”，长时间轮询应加大间隔或改用 heartbeat 形状，状态未变时也应直接回到自身。
- rubric 未覆盖的问题：各 Step 和 RPC 都用 Worker 时钟 `expiredByClock`（Flow 开始时间 + 14 天）做多余的守卫。它与服务端 Flow timeout 可能有微小偏差；因为只是 DeadEnd，Flow 继续运行，handler 仍会执行，所以没有实际危害，只是增加了复杂度。
- 好的方面：对非 422 的传输错误单独记为 "submission outcome unknown"，并在 README 说明；Java 阻塞 HTTP 设置了 8s 请求超时和 3s 连接超时（不能观察取消时推荐这样做）；超时 handler 把撤案和通知并行，且只在有 case number 时撤案。
- 通知服务不接受幂等 key，重试可能重复发送，README 已说明；这是服务本身的限制。
- 11/11
