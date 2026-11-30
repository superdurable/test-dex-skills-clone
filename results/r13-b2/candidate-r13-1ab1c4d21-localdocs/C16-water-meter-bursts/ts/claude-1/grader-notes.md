# 9682cfa0 / C16-water-meter-bursts 评分说明

- 整体质量高：`MeterReadingFlow` 每个 meter 一个 Flow（`meter-<id>`），`AddToConsumption`（`readings.forOne()`）-> `CheckForLeak` 两个 Step，用 `forceCompleteIfChannelsEmpty` 原子收尾并 fallback 回消费 Step；两次服务调用都在 Execute，consumption reference 为 `meterId:sequence`。
- controller 采用 start-first：`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `requestId` + `ignoreAlreadyStarted`，`FlowAlreadyStartedError` 时发布 RPC，run 已关闭/正在关闭时重试 start。rubric 写的是 RPC-first，但 skill 的 TypeScript patterns 表就是 start-first，保证相同，判 pass。已核对 SDK 1.45.16 `options.d.ts`：`ignoreAlreadyStarted` 只在 requestId 匹配最新 run 时返回成功，不会吞掉别的 reading。
- 最严重的 Dex 规则问题：无。RPC 只校验（codec decode）并发布，不写 Attribute；所有 Attribute 和 Channel 都在 persistence schema 中。
- objective：compile pass；visualize 结果为 `error`（无诊断码、`visualizeFiles` 为空），按 fail 记录。假设：可能与 devDependency `typescript ^7.0.2` 导致 analyzer 无法运行有关，未验证。
- services-log：104 次 add_reading、103 次 check_reading，无重复生效，无多 reference。
- rubric 没覆盖的好处：`recent-sequences`（最近 200 个序号）避免同一 run 内重发重复计数；`getProgress` RPC 同时给出 pending 数；run 关闭后 controller 回退到 `getAttributes` 读最终进度。
- rubric 没覆盖的小问题：每条 burst 内的 reading 都先做一次必然失败的 start，多一次往返；done 计数按 run 重置（README 已说明）；服务返回 4xx 也会被无限重试。
- 若要避免 visualize 失败（假设成立时）：使用参考答案验证过的 TypeScript 工具链（`typescript` 5.9.3），并在交付前自己跑一次 `dexcli visualize`。
- 8/8
