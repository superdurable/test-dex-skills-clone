# C17 069dd079 评分说明

- 整体质量较好：`FieldworkFlow` 是独立的顶层 Flow，Flow ID 即 fieldwork number；study 在 Execute 中用稳定 Request ID 启动子 Flow，用 reconcile Timer 通过 Client 读取子 Flow 的终态（`DescribeFlow` + `FieldworkResultAttr`），覆盖 completed/failed/stopped，full 与 quick 规则正确且每个 fieldwork 只计一次。
- quick study 收口后通过 `StopFieldwork` RPC 让子 Flow 自己调用 panel stop，payments 能真正停止；所有外部调用都在 Execute 中，WaitFor 只等 Timer/Channel，无锁问题。
- 最严重的 Dex 规则问题（item 3）：`HandleTimeout` 返回 `GracefulComplete`，而 `pollFieldwork` 仍是活跃 Step；GracefulComplete 要等其他活跃 Step 结束，所以 30 天到期后 run 的结束依赖下一次 poll，且 poll 写的 `stopped` 会覆盖 `timed_out`。skill 的 Flow timeout 规则写明：handler 中应用 ForceComplete/ForceFail 才会取消其他 Step。
- item 1 失败：另一请求已启动同号 fieldwork 时，`StartFieldwork` 把 `FlowAlreadyStartedError` 直接当作 joined（fieldwork.go:247-249），不校验已持久化的 `FieldworkSpecAttr`（panel、questionnaire）是否匹配，缺少 rejected admission 路径。遵循 skill `flow.md#child-jobs-with-their-own-identity` 中"认领他人启动的 run 前先核对业务身份"即可避免。
- 其他小问题（未计分）：`dexcli visualize` 报 `GetDexDisplay`/`GetDexSummary` 缺失、study 文件缺 `GetRPCs`、跨文件读取 `FieldworkResultAttr` 的诊断；controller 的 `getFieldwork` 把未记录结果的已关闭 run 一律显示为 failed（stopped 也会显示 failed）。
- `confirmStopped` 最多等 20 轮后把未确认的 fieldwork 列为 stopped，符合"accepted stop 即可"的要求。
- rubric 未覆盖的优点：study 的 controller 启动用内容哈希做 Request ID，同号不同内容返回 409；`failFieldwork` 在启动失败后也会调用 panel stop 防止继续付费。
- services 日志：`FW-S3-a` 两个不同 run 的 reference 各应用一次，是同号 retry 产生新 run，符合 per-run reference 设计。

rubric_passed/rubric_total: 7/9
