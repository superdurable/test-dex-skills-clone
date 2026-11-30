# 1e8e7da3 / C18-translation-accounts grader notes

- 整体质量高：三个 Flow（`TranslationFlow`、`SubmissionFlow`、`TranslationAccountFlow`）分工清楚；25 个固定 slot、Channel 大小限 500、close 时 `AnyOf(requests, wake)` 加 25 条 wake 通知、`RetireSlot` 用 `atMost(500)` 收回等待文档、`SlotDone` 计数结束 run，都正确。lock 只放在不做外部调用的 Step（`TakeRequest`、`FinishTranslation`）上，符合 attribute.md 的 lock 规则。
- translation 用 top-level Flow（Flow ID = submission number），account 用 30s Timer 轮询 `describeFlow` 等它结束，属于 rubric 允许的 Client 启动设计；vendor reference 来自文档（`translation-<number>`），重开的 account run 不会撞上旧结果。
- 最严重的 Dex 规则问题：没有明显违规。小的竞态：`OpenAccount`（`src/account-flow.ts:62`）无条件写 `intakeClosed=false` 且不持锁，若 close RPC 在第一个 Step 前到达会被覆盖（参考答案 adaptation 6 专门处理了这一点）；此时 wake 通知仍让 slot 退出，但关闭后被接受的文档可能留在 Channel 里，对应的 submission 会永远停在 `AwaitStart`。
- rubric 没覆盖的坏点：Node 内置 `fetch` 用 undici 的默认 `headersTimeout`/`bodyTimeout`（300s），vendor 调用 10 分钟到 6 小时才返回 header，真实时长下每次 attempt 都会在 5 分钟失败并重试，直到 72h 后 translation Flow 失败。Step 的 7h timeout 正确，但 HTTP client 自己的默认超时比调用短。沙箱里调用被压缩成 20s，所以日志看不出来。
- rubric 没覆盖的其他点：submission 的重新提交用固定 15s Timer 循环，没有退避，长时间拒绝会积累很多 Step 执行；`closeIntake` 遇到 `RpcLockConflictError` 时 controller 直接报 500，没有自动重试。
- 好的点：`admit` 的 requestId 用 ticket（含 run ID 和 attempt）去重，outcome 按 attempt 过滤 stale 消息；controller 额外实现了按编号查询、重试、停止。
- objective：compile 通过；`dexcli visualize` 报 10 个 `dynamic_class` 错误，原因是 Step 通过构造函数注入的 `() => Client` 等 provider 调用。typescript.md 正是推荐这种 provider，所以不算 skill 违规，是 analyzer 和 skill 指导之间的不一致。
- 可避免问题的 skill 指导：attribute.md 的规则「racing read-modify-write 要锁同一个 Attribute」（让 `OpenAccount` 也持 `intakeClosed` 锁并只在无值时写 false）能避免 `OpenAccount` 覆盖竞态；skills 目前没有提醒 HTTP 客户端默认超时必须覆盖调用时长，建议在 TypeScript patterns 的 `fetch(url, { signal })` 一节补充 undici 的默认超时。

rubric_passed/rubric_total: 10/10
