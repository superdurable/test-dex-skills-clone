# 2e91a022 grader notes

- 整体质量：能编译、visualize 通过，带一个集成测试，但核心设计是"单 Attribute + 共享锁 RPC 写入 + 墙钟 deadline"，没有用 Channel。
- 最严重的 Dex 规则违反：`placeBid` 和 `endAuction` 都带 `auctionLock`，并在 RPC 里对整个出价数组做 read-modify-write（`src/auction.ts:54-58,78-79`）。Inactivity Step 执行时也持有同一把锁，并发出价会被锁冲突拒绝，只能靠控制器无界重试（`src/controller.ts:16-26`）。
- 30 天计时：每次出价通过 `cancelingSteps` 重启 `AwaitInactivity`，但 Timer 时长来自 `deadline - Date.now()`，Execute 也比较时钟（`:32,:38`）。这是 rubric 明确的失败写法，WaitFor 也不确定。
- 存储与读取：2,000 条滚动窗口放在一个 Attribute 里，每次出价重写，每页读取都加载全部。
- rubric 没覆盖的：`configOverride.historyWindowEvents: 4000` 和 `stepDurability: 'sync'` 是无必要的配置调整；`startAuction` 要求调用方提供 `openedAt`，开拍时间不在 Flow 内部确定。
- 可避免失败的 skill 指引：
  - item 2/3：`core/patterns.md` Inbound event loop（RPC 只校验并 publish；"Why not write the transcript from the RPC"），以及 `core/attribute.md:46`（锁不排队）。
  - item 6：`core/patterns.md` Inactivity tracker、`core/timer.md:22`；`core/step.md:28`（WaitFor 确定）。
  - item 7/9/14：`core/attribute.md:27`、`core/data-handling.md:72`（增长集合用 chunked AttributeMap）。

10/16
