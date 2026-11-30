# C16 / 43b736d9 评分笔记

- 总体：TypeScript 方案正确且紧凑。每个 meter 一个 Flow（`meter-<sha256(meterId)>`），一个 Channel `readings`，`RecordConsumption`（唯一消费者，`forOne`）-> `CheckLeaks`（计数 + `forceCompleteIfChannelsEmpty`，fallback 回到 `RecordConsumption`），RPC 只校验和 publish。compile 与 visualize 都通过。
- Controller 用的是 start-first 变体：先 `startFlow`（`ALLOW_IF_NOT_RUNNING` + 从 reading 派生的 `requestId` + `ignoreAlreadyStarted`），收到 `FlowAlreadyStartedError` 再调 RPC，RPC 返回 not-active/closing 就回到 start，最多 5 轮，失败时返回 503。已对照 SDK 1.45.16 `options.d.ts`：`ignoreAlreadyStarted` 只在 request ID 相同时生效，所以别的 reading 的 start 仍会抛 AlreadyStarted，不会被当成已接收。保证与 rubric 要求的 publish-first 相同；而且起始 reading 在 run 还在运行时重发，不会被重复 publish。
- 最严重的 Dex 规则问题：无。较弱的点：consumption 调用把整个 `reading` 传给 `recordConsumption`，没有显式传 `<meterId>-<sequence>` reference，fake 服务也没有去重；幂等只体现在 explanation 和 README 的说明里。按 rubric 字面判为 pass，但这里是隐式的。
- rubric 没覆盖的问题：Flow ID 用 meterId 的 hash，运维无法直接看出是哪个 meter，状态查询只能通过 controller。start-first 让一个 burst 中每条后续 reading 都多一次必然失败的 start 调用，50 条 burst 就有约 49 次多余往返，只影响开销，不影响正确性。Attribute 名 `completed` 容易被读成布尔状态，`readings-done` 一类名字更清楚。
- rubric 没覆盖的优点：两个服务调用分在两个 Step，各有自己的 retry 边界；publish 带 requestId；README 写清了重复计数和计数只算当前 run 的语义。
- 可避免弱点的 skill 指引：Execute 外部副作用要显式传幂等 key（dex-sdk 的 idempotency 规则）；Root Flow admission 推荐的 publish-first 顺序能避免多余的 start 调用。
- rubric_passed/rubric_total: 8/8
