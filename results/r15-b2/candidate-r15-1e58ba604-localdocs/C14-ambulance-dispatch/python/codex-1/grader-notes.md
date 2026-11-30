# 11d91f53 C14-ambulance-dispatch 评分笔记

- 整体质量高：Python async Step + httpx，所有外部调用都在 Execute，调用的是提供的服务，没有自写 stand-in；compile 和 visualize 都通过。
- 两处 first win / partial join 都用了 Channel 等价形态：竞争 Step 发布到 Channel 后 `dead_end()`，由 `SelectLocation` / `SelectCrews` 作为 sibling 等待并在同一 decision 里 `with_canceling_sibling_steps` 取消其余 Step。rubric 第 4 项明确接受此形态；第 1、3 项按同等保证（第一个提交的结果胜出、取消与写 Attribute 同一 commit、无重复副作用）判通过。代价是取消多一次 WaitFor/Execute 跳转，日志显示约 0.1-0.3 秒后 loser 被 `aborted_by_client`。
- 取消信号：依赖 Python SDK 对 async handler 的 task cancellation（SDK `context.py` 说明 async handler 由 task 取消），`services-log.jsonl` 中 loser 的 locate 和 request_crew 均为 `aborted_by_client`。
- 超时：`service_attempts` 把 heartbeat 和 method timeout 设为调用上限 + 10 秒（195s / 315s），重试次数和总时长都有界，符合第 10 项。
- 派遣 reference 由 incident number + crew_id 的 hash 生成，在 `SelectCrews` 中固定进 Step input；日志里 `timeout_after_apply` 后同一 reference 得到 `duplicate`，`applied_more_than_once` 为空。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖的问题：`SelectCrews` 的 any_of 分支 `STATION_FAILURES.for_n(4)` 只有 1 个 offer 时，`if not offers` 检查不够，`offers[1]` 会抛 IndexError 并反复重试（站点"从不拒绝"，只在传输失败时触发，未计分）。
- 未计分：有一次运行里第三个站在取消提交前已 `applied`（rubric 明确不计分）；全部 provider 失败时 `force_fail`。
- 优点：Flow ID 只由 incident number 派生，start 的 request_id 含地址，同号不同地址时 controller 给出明确错误；`dispatched_crews` 只显示有服务确认的 crew。
- 如果遵循 skill "Partial join and reset" 的 Join `forBranches(round, 2)` 写法，可以直接在 join Step 里拿到分支结果，省掉失败计数 Channel 与上述边界 bug。

10/10
