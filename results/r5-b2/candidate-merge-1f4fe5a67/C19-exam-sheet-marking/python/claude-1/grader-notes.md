# b39f1094 (Python) grader notes

- 总体质量最高：完整实现了 core/flow.md 的顶层子任务模式（稳定 ID、Flow timeout、失败恢复 Step、RPC 上报 + reconcile Timer），单一 DispatchSheets 调度，限 10 与原子结束成立。
- 2,000 上限：RPC 锁 received-count 串行化；首批用 start attribute unqueued-first-batch 计数，OpenSession 在同一 commit 里发布并清零，快照只会多算，等价于共享锁。
- 结束：单一写者 Step，forceCompleteIfChannelsEmpty 检查 SHEETS 与 REPORTS。
- 失败项 6：控制器没捕获 FlowClosingError（SDK 1.45.17 中它不是 FlowNotActiveOrNotFoundError 的子类），session 正在结束时送来的 sheet 会得到未处理的异常，而不是"session 已结束"。
- 其他小问题：OpenSession 在 Execute 里对 >2000 抛 ValueError 会进入重试（控制器已先拦截）；ClientRef/SessionFlowRef 是构造后绑定；重复 sheet_id 在 active 时被消费后跳过，等于静默丢弃（rubric 未覆盖）。
- 失败项 6 原因：agent-slip。dex-app-builder/references/python/error-handling.md:23 列出 `FlowClosingError`（"re-read its retained terminal state"），core/error-handling.md:179 写明 Flow 关闭时 Dex 用这个类型化错误拒绝新请求，要匹配类型化错误。
- rubric_passed/rubric_total: 8/9
