# 674ba56a / C10-visa-filing 评分说明

- 整体质量高：WaitFor Timer 形态的 Polling（`CheckSecurityStatus` 每轮一次 `lookupStatus`，在 Execute 里），`goToMany` 同时启动 3 天 watchdog `CheckDeadline`，14 天 Flow timeout 加 `handleTimeout`，提交失败走 `onExecuteFailureProceedTo` 恢复 Step，状态写入 `view` Attribute 并配 `revision`，controller 用 `waitForAttributeMatch(greaterThan)` 等待变化。
- 所有写 `view` 的 Step 和 timeout handler 共用 `AttributeLock.of(view)`，终态先到先得，后到者看到终态后 `deadEnd`，没有 race；RPC 不加锁，因此锁跨 status call 不违反 item 10。
- 没有发现严重的 Dex 规则违反。
- 需要注意（不计分）：`lookupStatus`、`submit`、`withdraw` 都是 Java 阻塞调用，没有 client 超时，只靠 Execute method timeout 兜底（建议加上，不计分）。
- `handleTimeout` 在没有 case number 时也会按稳定 reference 调 `withdraw`。rubric 写的是"没有 case number 就跳过"，但这里的接口明确按 reference 幂等，还能覆盖提交请求还在途中的情况，判为更稳妥的等价设计。
- rubric 没覆盖的地方：好的一面是 `RetryStatusLookup` 让查询重试耗尽后只跳过这一轮，不会让整个 Flow 失败；不好的一面是 `selectPickupSlot` RPC 没加锁，在 `APPROVED` 状态下重复调用会多发几条 Channel 消息（只会消费第一条，没有实际危害）。另外 `handleTimeout` 的重试耗尽后没有 failure route。
- `dexcli visualize` 报两个 `start_input_unresolved` warning，原因是 Start 输入类型放在 `Models.java`；按 skill 的 FDG 指引把 Start 输入类型和 Flow 放在同一个源文件就能消除。
- 11/11
