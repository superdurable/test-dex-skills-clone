# C14 ambulance dispatch / 78753b4e 评分笔记

- 总体质量：高。编译和 visualize 都通过。整体结构正确：先 first-win 定位地址，再对五个站做 cancelling partial join（`forBranches(round, 2)` + sibling cancel），派车引用稳定。所有 Attribute 和 Join 都已声明，各外部调用都有自己的 timeout，controller 用 Client 读出调度员要看的状态。
- 最严重的 Dex 规则偏差（不算违规）：first-win 的取消没有放在获胜的 `Geocode` 自己的 decision 里。获胜结果先 `goTo(AcceptLocation)`，再由这个加锁的 Step 检查 Attribute 标记，然后用 `withCancelingSteps(..., Geocode)` 做 Flow 范围的取消（`src/flow.ts:201,234`）。输掉的请求要多等一个 Step 才被取消，在这段时间里还在计费。这和 skill 的写法不一致（skill 写的是 "winner returns `withCancelingSiblingSteps(decision, Work)`"，见 `typescript/patterns.md`）。由于没有竞态、输家最终也会被中止，第 1 条按等价设计判通过。
- 其他过度设计：`RecordCrewAnswer` 用 `crew-state` 锁再把一次关口，只有前两个答案才 `endBranch`；Join 本身已经保证只取前两个，这一步多余。第二个 Join `dispatch-done` 和 `WithdrawCrewRequests` 都重复做了撤回：`RequestCrew` 被取消后，在已取消的 execution 里又调一次 `withdrawCrewRequest`，这次调用不持久，也不受 signal 约束。不过撤回按 reference 幂等，结果仍然正确。
- rubric 没覆盖到的优点：`CrewRequestFailed` / `AbandonCrewSearch` 处理了凑不够两个 crew 的情况；派车耗尽重试后记成 `failed`，最终状态是 `dispatch-incomplete`；撤回失败的站列在 `unwithdrawn-stations` 里；start 用 requestId 加 `IdReusePolicy.DISALLOW` 做幂等。
- rubric 没覆盖到的缺点：`incident-status` 由多个 Step 写入，没有统一的锁。按现在的流程不会并发写，但以后改流程时容易出错。
- 如果遵循 skill 的 "First-win parallel Steps" 一节（获胜的 Step 在同一个 decision 里写结果并 cancelSiblingSteps），就能去掉 `AcceptLocation` 这一跳和锁里的标记检查。如果遵循 "Partial join and reset" 一节（branch 的 Step 直接 `endBranch`），就不需要 `RecordCrewAnswer` 这道关口。

10/10
