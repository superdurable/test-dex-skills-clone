# ead85003 / C2-stock-transfer 评分备注

- 总体质量高：start Step `CheckStock` 先查库存，库存不足以 `graceful_complete('refused')` 结束；四个阶段各自一个 Step，每个 1 小时 `total_duration` 重试，耗尽后经 `on_execute_failure_proceed_to` 走到对应的 undo Step。
- 补偿设计是每个失败点一个 undo Step（`UndoDispatch`..`UndoAddition`），各自按逆序撤销失败阶段和之前的阶段，1 天重试；属于 rubric 允许的"按失败点拆分"变体，等价于参考答案。
- 引用 `{flow_id}:forward:{stage}` / `{flow_id}:reverse:{stage}` 跨重试和 Worker 重启稳定，且撤销同时传原操作引用，假服务约定未生效的原操作撤销为 no-op，覆盖了"超时但已生效"的情况。
- 状态：`status` Attribute 在 start 时通过 `with_attribute` 原子初始化为 `in_progress`，Step 设置 `completed`/`refused`/`failed`，并有 `detail` 区分 `reversed` 与 `recovery_incomplete`；均在 `PersistenceSchema` 中声明。
- 控制器：`start_flow` 用调用方 transfer ID 作 Flow ID，带确定性 `request_id` 和 `ignore_already_started`，`get_attributes` 读同一 Flow ID。已核对 SDK 1.45.17 中所有用到的 API 和参数存在。
- 未发现 Dex 规则违规。较小的问题：补偿进行中状态仍为 `in_progress`，员工看不到"正在撤销"；库存检查与扣减之间非原子（README 已明确说明需要真实服务做条件扣减）。
- rubric 未覆盖的优点：`heartbeat_timeout` 设为服务端允许的最小值 10s 且与 execute 超时一致；`CheckStock` 本身也有失败路由（`CheckFailed`），不会因检查不可用而让 run 直接失败；README 清楚写明真实服务需要的去重和 fencing 约定。
- rubric 未覆盖的缺点：`visualize` 有一条 `start_input_unresolved` 警告（`Transfer` 定义在另一个文件），不影响正确性。
- 无失败项，无需额外 skill 指导。

14/14
