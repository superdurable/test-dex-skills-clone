# C17 a799ab5d 评分说明

- 整体质量：结构清楚。fieldwork 是独立的顶层 Flow，Flow ID 就是 fieldwork 编号，Request ID 稳定且绑定完整请求，已启动时会检查持久化的 `FW_REQUEST`。结果经 RPC 写入 Channel 持久化，另有每小时一次的 reconcile Timer。quick 关闭前先把停止名单提交为 `P_STOPPING`，再在无锁 Step 里调用 `stop_flow`。全程没有声明锁，也就不存在锁下调用外部系统的问题。
- 最严重的 Dex 规则问题：30 天超时处理器 GoTo `ReportFieldwork`，后者返回 `graceful_complete`（`fieldwork_flow.py:97,122-125`）。GracefulComplete 会等待仍在运行的 `RunFieldwork`（方法超时 31 天、最多 3 次尝试），所以 fieldwork 到 30 天并不会结束，仍在付费。`verify.py` 只检查 `FW_OUTCOME`，没检查 Flow 状态，所以没发现这一点。
- 第二个问题：编号被其他请求占用时（rejected admission），记成 `P_FAILED`（`study_flow.py:80-84`），没有单独的状态。它还被计入 quick 的法定数：`required_ended` 用的是 `ceil(n/2)`，不是 `min(ceil(n/2), admitted)`，导致 item 1 和 item 5 失败。
- rubric 没覆盖的问题：
  - 坏的方面：Client 通过可变的 `Links` 对象在构造后再绑定（`controller.py:71,77`），属于构造后注入的变体。
  - 坏的方面：所有启动都放在一个 Step 里，用 `asyncio.gather` 批量执行，Step 用完重试后没有恢复路径，study 会直接失败。
  - 坏的方面：子 Flow 先报告再完成，读取和停止针对的都是最新 run（run isolation 不计分）。
  - 好的方面：`retry_fieldwork` 用了 `ALLOW_IF_NOT_RUNNING`，每次重试用新的 Request ID，策略正确。
- 遵循以下 skill 指导即可避免上述失败：
  - item 3：SKILL.md 的 "Graceful timeout" 行和 `flow.md` 的 "Timeout handler" 都写明：处理器记录结果后用 ForceComplete 或 ForceFail 关闭，因为 GracefulComplete 会等待其他活动 Step。
  - item 1 和 item 5：SKILL.md 的 "Child jobs with their own identity are top-level Flows" 写明：身份不匹配时记录 rejected admission，并且 never wait for, count, or stop that run。

6/9
