# 29fa7e4f grader notes

- 总体：设计正确完整。RPC 只做 validate 和 publish，不持锁。`AwaitBids` 把出价追加到 50 条一块的 AttributeMap，并循环回自己来刷新 30 天 Timer。结束时用 `force_complete_if_channels_empty` 排空出价 Channel。读路径用 Client 精确读取需要的 chunk。
- 客观检查失败：`dexcli visualize` 报两个 error。一是 `go_to(self, input)`（flow.py:165）触发 `dynamic_class`，二是 `unknown_step_target`，所以 FDG 生成不了。运行时 `go_to` 接受已注册的实例，可以执行。
- Skill 规则偏离（不影响通过）：`EndLot` 也消费 `BIDS` 并写历史（flow.py:178-183）。这违反 skill 的 "Keep the waiting Step the only consumer of the reply Channel"。不过它只在 `AwaitBids` 退出后顺序执行，没有并发写者。
- rubric 没覆盖的点：
  - 好：结束后出价有明确拒绝；`end_auction` 重复调用被拒；读页时检查 chunk 滚动并重试。
  - 小问题：`skip_timer` 的 `StepExecutionId("AwaitBids")` 格式可能不对，只影响演示；`bid-chunks` 只在模块级 helper 里访问，触发 `unused_resource` 警告。
- 哪条 skill 指导能避免：
  - visualize error：`dex-app-builder/references/fdg-authoring.md` 的 `unknown_step_target` 一行，以及 `python/patterns.md` 示例的写法 `go_to(AwaitInbound, ...)`（用类，不用 `self`）。
  - 双消费者：`core/patterns.md` Inbound event loop 最后一条。fallback 应回到等待 Step 去记录剩余出价。

16/16
