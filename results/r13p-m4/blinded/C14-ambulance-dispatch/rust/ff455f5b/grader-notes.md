# C14 ambulance dispatch / ff455f5b 评分说明

- 整体质量高：Rust 实现，编译和 `dexcli visualize` 均通过；first-win（`GoToMany` + `cancel_sibling_step`）、有界重试加 `on_execute_failure_proceed_to` 的失败分支、按 incident+crew 的稳定 dispatch reference、超时预算全部正确。services-log 证实失败的 lookup 和三个落选站点都是 `aborted_by_client`，且没有重复 dispatch。
- 没有严重的 Dex 规则违规。轻微问题有三点：
  - 分支用 `StepDecision::dead_end()` 结束（`RequestCrew`、`LookupGaveUp`），但 SDK 文档说 `dead_end` 只用于之后会由 RPC 或外部恢复的 Flow；Join 的 `end_branch` 更符合语义。
  - `CollectCrews` 用 `condition_results(...).unwrap_or_default()` 吞掉了解码错误，出错时会被当成“没有 crew”而 `force_fail`。
  - 每次 HTTP 调用都新建一个 tokio current-thread runtime，并每 100ms 轮询一次 `is_cancelled()`。功能正确，但不够简洁。
- 机制差异（已按等价判通过）：
  - 第 4、5 项：用 Channel `crew-answers` 加 `for_n(2)`，再由 `cancel_step(&RequestCrew)` 取消其余请求，替代了 Join 的 fork 和 `forBranches(round, 2)`。rubric 允许这种 result-equivalent 做法；每个站点 Step 只 publish 一次，取消和进入 dispatch 在同一个 decision 里。
  - 第 3 项：location 不是由胜出的 Execute 在取消的同一个 commit 里写入，而是由下一个 Step `LocationFound` 在 `LOCATION.lock()` 下先检查再写入。只有胜出者能调度到它，所以“只有胜出者记录”的保证不变，只是 location 晚一个 commit 才可见。
- 站点列表来自 `GET /stations/nearest`，没有写死。provider 和站点调用都能感知取消，并设了 client timeout，Rust 阻塞 I/O 的推荐项满足。
- rubric 没覆盖到的：
  - 好的一面：controller 用稳定的 `request_id` 加 `ignore_already_started` 让重复上报保持幂等；`LookupGaveUp` 在锁内做 read-modify-write，避免并发失败分支之间的竞争。
  - 坏的一面：`STATUS` 由多个 Step 写入，部分写入没有加锁。目前是顺序或同锁执行，没有实际竞争，但比较脆弱。
- 若遵循 skill 的 "Partial join and reset" 推荐形状（Join 加 `end_branch`），可以避免用 `dead_end` 结束分支，也不需要额外的失败 Channel。

10/10
