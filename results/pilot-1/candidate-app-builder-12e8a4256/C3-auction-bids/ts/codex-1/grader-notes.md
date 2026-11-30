# 2d5dbb08 grader notes

- 整体质量：能编译、visualize 通过，但设计是"单 Attribute + RPC 加锁写入 + 墙钟 deadline"，偏离 Dex 的 inbound event loop 和 inactivity tracker 两个模式。
- 最严重的 Dex 规则违反：`placeBid` 带 `lockAttributes` 并对 `auction-state` 做 read-modify-write（`src/auction.ts:38-41,60`），并发出价会得到 `RpcLockConflictError`，控制器只能无限重试（`src/controller.ts:14-21`），违背"并发出价不能被拒"。
- 第二个问题：30 天无出价靠 `deadline - Date.now()` 计算 Timer 时长并在 Execute 里比较时钟（`:18,:23`），WaitFor 不确定，也不是"每次回到同一 Step 重新注册 Timer"。
- 存储：2,000 条出价放在一个 Attribute 里，每次出价重写整个窗口；读取每页都加载全部 2,000 条。
- rubric 没覆盖的：控制器在本地也做了一遍校验；`getDexSummary`/`getDexDisplay` 是无用 RPC；README 对锁冲突、时钟同步的说明较诚实。
- 可避免失败的 skill 指引：
  - item 2/3：`core/patterns.md` Inbound event loop（RPC 只校验并 publish 到 Channel；"Why not write the transcript from the RPC"）。
  - item 6：`core/patterns.md` Inactivity tracker 与 `core/timer.md:22`（每次活动后回到新建 Timer 的 Step）；`core/step.md:28`（WaitFor 保持确定性）。
  - item 7/9/14：`core/attribute.md:27` 与 `core/data-handling.md:72`（增长的集合用 sequentially chunked AttributeMap，不用单个不断重写的数组）。

10/16
