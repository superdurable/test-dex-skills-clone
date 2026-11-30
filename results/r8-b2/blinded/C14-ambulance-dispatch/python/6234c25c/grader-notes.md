# C14-ambulance-dispatch / 6234c25c 评分说明

- 总体质量较好：first-win 定位（GoToMany + with_canceling_sibling_steps）、provider 有界重试 + ExecuteFailure 路由 dead_end、五站并行 + 取 2 后取消其余、按 `<flow id>/<crew>` 稳定 reference 派车，业务行为都正确；provider 与 station 调用为 async，取消能关闭打开的请求，heartbeat_timeout 覆盖分钟级静默调用。
- 最严重的问题（不在 rubric 中）：`dexcli visualize` 失败，10 个 Step 都缺 `dex:group` 与 `dex:explanation` 指令（20 个 error）；README 自己承认没加 FDG 注释、没验证 visualize。
- 与 skill 推荐模式的偏离：五站汇合用普通 Channel `CREW_ANSWERS` + `for_n(2)`，而不是 skill "Partial join and reset" 推荐的 Join fork + `for_branches(round, 2)` + endBranch。单轮、单消费者下保证等价，按评分规则 2 判通过，但失去 round 隔离，循环扩展时需要改写。
- 赢家位置不是在赢家 Execute 的同一 commit 中写入，而是多一个 AcceptLocation Step 在锁下只保留第一个位置；保证等价但多一步，且 AcceptLocation 再次 with_canceling_steps(GeocodeAddress) 是冗余的。
- 取消其余站点用 Flow 级 with_canceling_steps(RequestCrew) 而非 sibling cancel；本流程只有一轮，效果相同。
- rubric 未覆盖的加分点：controller 使用 request_id + ignore_already_started 使上报可安全重试；DispatchCrews 有失败路由并写 STATUS 便于调度员查看。
- rubric 未覆盖的扣分点：所有 provider 失败或 >3 站失败时 force_fail（题目未说明，可接受）；多个 Step 共享 STATUS 锁，使并行分支的失败路由串行，但没有 RPC 抢锁，不违规。
- 若遵循 skill `references/fdg-authoring.md`（每个 Step 一个 dex:group 与 dex:explanation）并在交付前跑通 `dexcli visualize`，可避免 visualize 失败；若遵循 `patterns.md#partial-join-and-reset`，会使用 Join 而非 Channel。

10/10
