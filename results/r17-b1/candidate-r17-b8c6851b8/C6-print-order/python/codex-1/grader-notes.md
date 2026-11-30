# d51e249e / C6-print-order 评分说明

- 整体质量高：StartRenders 用 Join `fork` + `go_to_many` 一次开出每张照片的分支，PackOrder 用 `for_all_branches` 等齐，Execute 里汇总并 `graceful_complete`，结构与参考答案一致。
- 渲染调用在 async Execute 中（`AsyncWorker` + `allow_async_handlers=True`，SDK 1.45.18 支持 `AsyncContext`），method/heartbeat timeout 各 6 分钟，覆盖 5 分钟的静默调用；retry `total_duration=1h`；`asyncio.timeout(315)` 与 httpx 310 s 超时给出可取消的单次上限。
- 比参考答案多做了失败路由：`on_execute_failure_proceed_to(RecordRenderFailure)` 在重试耗尽后仍 `end_branch` 一次，其他照片不被阻塞，订单以 failed 结束并在 `ORDER_STATE` 记下失败的照片位置。rubric 没有对失败路由计分，这里是加分项。
- 状态用 `ORDER_STATE` Attribute（start 时经 `with_attribute` 写入 rendering），controller 用 `describe_flow` + `get_attributes` 读取，并对非 RUNNING/COMPLETED 的 rendering 状态兜底为 failed。
- 服务日志：202 次 applied、2 次 unavailable（注入故障），`applied_more_than_once` 与 `several_references` 都为空，没有重复渲染。
- 最严重的 Dex 规则问题：无。
- 小问题（不扣分）：Flow ID 用 `sha256(order_number)`，从订单号推导且确定，但员工无法从 ID 直接看出订单号；PackingSummary 多带了 order_number，没有影响。
- PackOrder 里核对 position 是否为 1..branch_count，属于防御性检查，在 Join 语义下不会触发，但无害。
- rubric 遗漏：没有对重试耗尽后的失败路由和订单失败状态计分；本解在这一点上做得比参考答案更完整。
- 时钟判断：没有自定义截止时间守卫，重试预算完全交给 Step retry policy，符合 skill 中“重试预算 = retry policy total duration + 失败路由”的规则。

11/11
