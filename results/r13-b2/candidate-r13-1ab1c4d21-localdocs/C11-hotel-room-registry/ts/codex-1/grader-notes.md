# a1398f68 / C11-hotel-room-registry 评分说明

- 总体质量高：每个房间一个长期 Flow，Flow ID 用 sha256(JSON 数组) 编码，无歧义；PMS 调用放在不加锁的 `RegisterRoom` Execute 里，同一次 commit 写入 `state` 与 `revision=1`；key-card 调用不持锁，由加锁的短 Step `SaveKeyCards` 写回结果并递增 revision；`deadEnd()` 让 Flow 保持打开。
- 启动身份正确：`requestId` 取完整注册信息的 digest，`DISALLOW` + `ignoreAlreadyStarted`；已启动错误分支读取 Flow 里的 `registration_details` 比对后返回 409，符合 `error-handling.md` 的 read-and-verify 规则。
- 并发与刷新：`editRoom` 持 `roomLock` 并校验 `expected_revision`，锁冲突和过期都提示重试；`/changes` 用 `waitForAttributeMatch(revision > after)` 后读取。
- 最严重的 Dex 规则问题（item 5 失败）：`SetupKeyCards` 的 `executeRetry` 本身有界（4 次 / 40 分钟），但 `ExecuteFailure.proceedTo(RetryKeyCards)` → 60s Timer → `goTo(SetupKeyCards)` 无轮次上限也无 Flow timeout，相当于永不放弃；`RetryRegistration` 对 PMS 也是同样的无限循环。永久错误会一直重试，且不记录错误。
- 遵循 skills 可避免：`step.d.ts` 的 "Keep retry budgets bounded" 与 `patterns/parallel.md` 的 "Bound the loop with a round limit or the submit Flow's timeout"；参考答案的做法是耗尽后写 `key_card_error` 并保持房间打开。
- key-card 调用传入 `context.cancellationSignal`（node http `signal`），超时 9m 覆盖 8m 调用，无需额外 client timeout。
- rubric 未覆盖的点：`revision` 用 `doubleCodec` 而非整数 codec，整数值下比较精确，可接受但不够规范；投影采用单个 JSON `state` 列 + generated columns，自带 Postgres 冒烟验证（`.local/verify/projected-final.json`）；PATCH 支持 Idempotency-Key 去重，属加分项。
- 服务日志：每个 business key 各调用一次 PMS 与 key-card，无重复 apply，reference 稳定。

9/10
