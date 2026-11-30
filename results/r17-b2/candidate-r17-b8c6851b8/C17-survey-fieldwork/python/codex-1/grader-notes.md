# 46450204 / C17-survey-fieldwork 评分笔记

- 整体质量：高。`FieldworkFlow` 是顶层 Flow，Flow ID 只由 fieldwork number 派生（`jobs.py:18-30`）；study 用稳定 Request ID（study run + 完整请求的哈希）启动它，冲突时只有持久化的 `FIELDWORK_REQUEST` 相等才认领，否则记为 not admitted（`jobs.py:42-66`）。
- 结果跟踪用 Timer 加 Client 按 run ID 读取（`ObserveFieldwork`），能观察到团队 `StopFlow`、超时和失败；quick 法定数是 `min(ceil(n/2), admitted)`，按 panel_id 去重（`study.py:95-118`）。
- 停止路径：run 级 `request_stop` RPC -> `StopPanel` 调用面板 stop -> `force_complete`；30 天 Flow timeout 用 HANDLER 走同一条停止路径，没有 Timer Step 或 GracefulComplete。
- 锁设计干净：RPC 只锁 `STOP_REQUESTED`，Step 不持有这把锁；Step 跨面板调用持有 `PROVIDER_STARTED` 锁，但没有 RPC 用它，所以没有被拒的 RPC。
- 最严重的 Dex 规则问题：没有会扣分的违规。小问题是 `FieldworkJobs.client` 在构造后才赋值（`controller.py:182`），属于构造后注入；skill 要求通过 Flow 构造函数注入 Client provider（`control-structures.md`、`flow.md`），改成传 `lambda: client` 的 provider 就能避免。
- 面板报告失败时，fieldwork Flow 是以 failed Outcome `force_complete`，没有让 Flow 失败；业务上失败已经持久记录，按第 2 项算通过，但 Dex 层面 Flow 状态显示 completed，团队只按 Flow 状态查时会误读。
- rubric 没覆盖的问题：`StartPanel`/`PollPanel` 遇到 4xx（例如 bad_request）会无限退避重试，没有上限，也不会失败（`fieldwork.py:48,82`）。claim 时如果最新 run 刚结束，读到的 `describe_flow` 可能是已结束的 run，这是很小的竞态。
- rubric 没覆盖的优点：提前到达的 stop 用 `EARLY_STOP` 处理，start 确认后再停；`PollPanel` 先看到 stopped 时沿用 `STOP_CAUSE`，所以 study 的 stopped 列表依然准确。
- 服务日志：`deadline-*` 两个号码各有两个 reference，是 agent 自己做超时后重开测试时产生的不同 run，没有重复副作用。

rubric_passed/rubric_total: 9/9
