# 44df7e57 grader notes

- 整体质量：业务设计完整、正确。出价 RPC 不加锁，只 publish；等待 Step 用 `AnyOf(bids, end, Timer)` 循环；分块 AttributeMap 加保留窗口删除；关拍有 drain。但 `dexcli visualize` 报 6 个 error，objective 判 fail。
- 最严重的 Dex 规则违反：第二个 Step `DrainBids` 也消费 `incoming-bids` 并写历史（`:234-235`），违反 `core/patterns.md:377`"waiting Step 是唯一消费者"（item 3）。
- visualize 失败（rubric 没覆盖）：Execute 通过闭包 `next()` 和 helper `drain()` 返回决策（`hidden_dex_decision`，`:202-212`）；map 加载在嵌套函数里动态计算（`dynamic_resource_access`，`:123-127`）。我核对过 SDK 1.45.16，per-movement `StepOptions` 会整体替换静态选项（`worker-dispatcher.js:583`），所以运行时能用，但 FDG 无法静态分析，而且 `getStepOptions` 里的 timeout/retry 会被覆盖掉。
- rubric 没覆盖的其他点：`endAuction` 锁了 `outcome`，而 Step 执行时也锁 `outcome`，卖家关拍可能锁冲突（控制器重试 8 次）；`newest-bids` 冗余存了一份最新 50 条；旧页用 invocation 的 `loadAttributeMapInstances` 读，已对照 SDK `client.js:270-298` 和 `invocation-context.js:263` 确认可行。
- 可避免失败的 skill 指引：
  - item 3：`core/patterns.md:377`（drain 的 fallback 回到等待 Step，由它记录剩余出价）。
  - visualize：`dex-app-builder/references/fdg-authoring.md:203` `hidden_dex_decision`（Step 方法直接返回 Dex 决策，helper 只算输入或记录状态），map 实例在 Step options 里静态选择。

15/16
