# 0ea68c86 / C13-archive-digitization 评分笔记

- 整体质量高：`StartDigitization` 用 `Join.fork` 同时启动 `RecognizeBoxText` 和 `CorrectBoxColors` 两条链，每次 Execute 处理一个 box 后 `go_to` 自身；`FinishDigitization` 用 `for_all_branches` 等两条链都结束后再 `graceful_complete`。compile 和 `dexcli visualize` 都通过。
- 暂停：WaitFor 中的 1 分钟 durable Timer，并与 stop 唤醒 Channel 做 `any_of`，stop 可以提前结束暂停（属于不计分的可选做法，设计正确，因为 Execute 仍以 `stop-requested` Attribute 为准）。
- 停止：`stop_digitization` RPC 加锁写 `stop-requested` 并发布唤醒消息；每条链在下一个 box 的 Execute 开头、调用服务之前检查，然后写 `stopped_early` 并 `end_branch`（dead_end），不会取消正在处理的 box。
- 重启安全：box 编号经 Step input 和 `*-boxes-done` 一起提交；服务调用参数 (collection_id, box_number) 加上 `IdReusePolicy.DISALLOW` 的 Flow ID，构成每个 run、kind、box 稳定的引用。
- 时间预算：heartbeat 和 method timeout 都是 30 分钟，服务调用有 25 分钟 `asyncio.wait_for`，重试有最大次数和总时长；连续失败时进入 `FailOcr`/`FailColor`，把该 kind 标记为 failed，另一条链不受影响。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的优点：用 SDK 的 `Join` 原语代替手写 join；增加了失败分支，状态多出 `failed`；README 写明了对“同一 customer”的假设。
- rubric 没覆盖的小缺点：服务调用没有显式命名的 idempotency key，只靠 (collection_id, box_number) 参数隐式承担；如果以后换成允许复用 Flow ID 的策略，这个引用就不再唯一。`StartDigitization` 中 `total_boxes <= 0` 的分支没有走 Join，但行为正确。
- 没有失败项，不需要指出对应的 skill 指导。
- 11/11
