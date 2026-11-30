# b19c0a77 (Python) grader notes

- 整体质量好：每 meter 一个 Flow，`AwaitReading` 唯一消费 `READINGS`，`AddConsumption` -> `CheckLeak` 两步顺序执行，结束用 `force_complete_if_channels_empty` 回到 `AwaitReading`；Execute 失败进入 `ParkFailedReading` 记录后继续，不会让安静 meter 的 run 卡住。
- Controller 符合要求：RPC 先行，not running 时 `ALLOW_IF_NOT_RUNNING` + reading 派生 request_id + `ignore_already_started` 启动，AlreadyStarted 重试 RPC，Closing/锁冲突有界退避。
- 最严重的 Dex 规则问题：RPC `accept_reading` 加锁 `RECEIVED`，并写 `RECEIVED` 和 `ACCEPTED_SEQUENCES`，`RECEIVED` 又被处理 Step `CheckLeak`/`ParkFailedReading` 读取用于输出。实际危害小（Step 只读不写），但违反"RPC 只校验并 publish"的规则；且所有 RPC 抢同一个单例锁，burst 并发时会产生 RPC lock conflict，靠 20 次退避兜底。
- rubric 未覆盖：`received` 计数让运营人员看到"已接收/已完成"，业务上有用，但应由 Step 维护或直接读 Channel 待处理数。
- item 7 失败 — `skill-gap`（偏弱）：规则写在 `dex-sdk/references/core/patterns.md:413`（Inbound event loop："It writes no Attribute that the waiting Step reads or locks"），但本 case 对应的 "Drain an external Channel" 小节（patterns.md:500-516）没有重复这条，只在骨架里写了 `Queue.publish(message)`。
- 失败原因建议：在 Drain an external Channel 小节加一句"RPC 只校验并 publish，不写 Step 读取或加锁的 Attribute；去重靠消费 Step 或外部 reference"。

7/8
