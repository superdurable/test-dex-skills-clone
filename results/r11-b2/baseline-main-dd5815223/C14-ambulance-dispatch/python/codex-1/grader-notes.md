# C14 b1bd9468 评分备注

- 总体质量较好：compile 与 `dexcli visualize` 均通过；首胜查询、失败分支收尾、两站取先、兄弟取消、稳定 dispatch reference、Attribute 可读性都正确实现，fake 服务还用 sqlite 模拟了超时后去重。
- 最严重的 Dex 规则问题：两处并行汇合都用 Channel 计数（`GEOCODE_RESULTS`、`CREW_OFFERS` + `for_one`/`for_n(2)`），没有用 Join（fork + `end_branch` + `for_branches`）。skill `channel.md` 与 `patterns.md`（Await parallel Steps）明确要求用 Join 汇合并行分支，而不是数 Channel 信号。第 4 项因此判 fail。
- 第 1、5 项按“不同机制、相同保证”判 pass：取消发生在收集 Step 的决策中，与 cancelling partial join 的保证相同，只是比 winner 自取消多一次任务往返。
- `ChooseLocation` 用 `with_canceling_steps`（Flow 范围）而非 sibling 取消，此处效果相同。
- 额外的 `WithdrawCrewRequests` Step 显式撤回其余站点请求，属业务上的加分项，但与取消并行，不影响正确性。
- rubric 未覆盖：`RequestCrew` 在请求被撤回时 `dead_end` 不发布，若改用 Join 会违反“每个分支每轮恰好上报一次”；Channel 设计下无害。`DispatchCrew` 以 `graceful_complete` 结束，GracefulComplete 会等其他活跃 Step，两次派车都会完成。
- 超时：provider 与 station 均为 async 调用，可感知取消，并设 5 分钟 method/heartbeat timeout；同步的 dispatch/withdraw 调用只是本地 sqlite（timeout=1），无需 client timeout。
- 若遵循 skill `patterns.md#partial-join-and-reset` 与 `channel.md` 开头“To join parallel branches, use a Join”，可避免第 4 项失败。

rubric_passed/rubric_total: 9/10
