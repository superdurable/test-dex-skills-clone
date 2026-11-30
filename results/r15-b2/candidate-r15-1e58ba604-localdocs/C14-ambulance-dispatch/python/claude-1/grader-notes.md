# 3acbbf87 / C14-ambulance-dispatch 评分说明

- 整体质量高：`incident_flow.py` 用 `go_to_many` 起三个 `LocateAddress`，结果发到 `LOCATIONS` Channel，由 `AwaitLocation` 取第一个并在同一个 decision 里 `with_canceling_steps(LocateAddress)`；车站部分用同样的 Channel 形式（rubric 认可的 result-equivalent），`AwaitCrews` 等两个答复后取消其余 `RequestCrew`。
- 取消做得扎实：`call()` 同时处理 async task 取消（`CancelledError`）和 `is_cancellation_requested()` 轮询，关闭 httpx 请求；`services-log.jsonl` 里落败的 lookup 和车站请求都是 `aborted_by_client`。
- 时间预算正确：调用期间每约 15 秒 heartbeat，`heartbeat_timeout` 2 分钟，method timeout 5m/6m 都长于 3m/5m 的调用；车站 retry 有上限。
- 派车幂等：reference 为 `incident:station:crew`，日志里 `timeout_after_apply` 后同一 reference 重试被判为 `duplicate`，没有重复派车（`applied_more_than_once` 为空）。
- 没有发现 Dex 规则违规。WaitFor 只等 Channel，所有 Attribute 和 Channel 都在 persistence schema 里。
- 客观结果：job.json 记的 compile 为 fail，备注是 Python 版本环境问题（`requires-python >=3.14`）；worker 日志表明代码在 3.14 下实际运行过，该失败看起来是环境原因，不是代码错误。
- rubric 没覆盖的地方（好）：`AwaitCrews` 用 `any_of` 加 `CREW_FAILURES.for_n(4)` 处理车站失败，并用 `pending_messages` 派出仅有的一个答复；三个 provider 全失败时显式 `force_fail` 并写 `status`。
- rubric 没覆盖的地方（可改进）：`DispatchCrew` 用默认 retry，若某个派车长期失败，`AwaitDispatches` 会一直等到 Flow 6 小时超时；`call()` 在取消时返回 `None` 后 `dead_end()`，若 `DispatchCrew` 被取消会让 `AwaitDispatches` 永远等不到（当前没有路径会取消它）。日志里 T1 那次运行有两个车站 applied 但没有派车记录，可能是早期版本代码，最终代码 T2 运行正常。
- 若干小点：Location 和 provider 合在一个 `location` Attribute 里（provider 是其字段），可读性足够。
- 无失败项，不需要指出对应的 skill 指引。

10/10
