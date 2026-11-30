# 0ef886da / C14-ambulance-dispatch 评分说明

- 整体质量高：TypeScript 解答调用全部 provided services（未写替身），三家 geocoding 并行、五站请求、两站答复后派车，取消信号经 `context.cancellationSignal` 传给 `fetch`，日志显示落选的 lookup 和 crew request 都是 `aborted_by_client`，dispatch 的 `timeout_after_apply` 后重试被 `duplicate` 去重，无重复派车。
- 设计与参考不同：first win 和 partial join 都用 Channel + 单个消费 Step（`AwaitLocation`、`AwaitCrews` 循环 `forOne`）代替 winner 自己 `withCancelingSiblingSteps` 和 Join `forBranches(round, 2)`。取消在消费 Step 的同一 decision 内完成，没有竞态、没有重复副作用，rubric 第 4 项明确接受该等价形态，第 1、3、5 项按"不同机制、同等保证"判过。
- 代价：落选请求要多等一次 Step 调度才被取消（比 winner 直接取消略慢）；`withCancelingSteps` 按 Step type 全 Flow 取消，而非仅 siblings，这里每个 Flow 只有一次 incident 所以无害。
- 最严重的 Dex 规则问题：无。超时预算正确（lookup 4min、crew 6min heartbeat/method timeout），WaitFor 纯等待，schema 完整声明。
- 客观检查：compile pass；job.json 中 visualize 为 `error` 且 `visualizeFiles` 为空，按模板记为 fail，未重跑；可能是工具未能分析该文件，而非 FDG 诊断，rubric 未覆盖此项。
- rubric 未覆盖的优点：`FindStations` 用 station directory 取五站（非硬编码）；dispatch 失败经 `DispatchGaveUp` 记录到 `dispatchFailures`；所有 provider 失败或可用站不足两个时明确 `forceFail` 并写状态。
- rubric 未覆盖的小问题：`main.ts:37` 用 `as never`/`as unknown as` 强转 `getAttributes` 结果，类型安全较弱；`AwaitCrews` 每条消息一次 Step 循环，比 Join 一次等待两条更啰嗦。
- 若遵循 skill `typescript/patterns.md` "First win: the winner returns withCancelingSiblingSteps" 和 partial-join 指引，可得到更直接、取消更及时的形态；本次没有因此失分。

10/10
