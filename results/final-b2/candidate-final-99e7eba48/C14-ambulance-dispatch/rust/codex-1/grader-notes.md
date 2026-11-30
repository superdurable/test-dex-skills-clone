# 11bf0662 (Rust) grader notes

- 整体结构对：两段都是 GoToMany 加内部 Channel 加仲裁 Step。`ChooseLocation` 和 `SelectCrews` 按 Step type 取消其余 Step；失败路由只结束本分支；引用稳定。代码很简略，所有状态塞在一个 Attribute `dispatch-state` 里，provider 只记成数字下标。
- 最严重的问题：provider 和站点的调用都不检查 `context.is_cancelled()`。源码注释直说 fake 调用"立即完成、没有打开的远程请求"，等于忽略了提示里"请求打开期间按分钟计费、要立即结束"。agent 改用后续 Step 里显式调用 `end_lookup` 和 `withdraw_station` 来补，但这关不掉被取消 Step 里正在进行的调用。
- `RequestCrew` 没有失败路由：一个站点耗尽重试就让整个 run 失败。提示说站点从不拒绝，rubric 不评。
- rubric 没覆盖：用单个复合 Attribute 存全部状态，provider 是 `usize` 下标，调度员看不到 provider 名字。
- 失败归因：
  - item 1: skill-gap。core/patterns.md:163 和 :547 只说"Losers must be safe to cancel or harmless to finish"，rust/primitives.md:511 的 First win 一行也没要求败者的 provider 调用观察 `context.is_cancelled()` 并关闭请求。只有 typescript/patterns.md:178 写了 "Losers watch context.cancellationSignal"。rust/primitives.md:430 只是泛泛说协作式取消。
  - item 5: skill-gap。core/patterns.md:138-146 的 cancelling partial join 没说被取消的分支要靠取消信号撤回外部请求，Rust 参考文档也没写。

8/10
