# 1e1a7e4a (Python) grader notes

- 整体：单文件 app.py 同时放两个 Flow（visualize 因 multiple_flows 失败，不计入 rubric），代码紧凑但业务逻辑正确：top-level Fieldwork Flow + 稳定 hash ID + 30 天 Flow timeout（HANDLER）+ 结束后 RPC 通知 study。
- quick study 的关闭步骤对每个未结束的 fieldwork 调用 stop RPC（锁 OUTCOME，已结束则拒绝），再等待终态并读 OUTCOME，竞态中先结束的 panel 记为 ended；处理比 7b9fe848 / c8d0eedc 更完整。
- 小问题：COMMANDS Channel（app.py:50）定义了但没声明也没使用；CloseStudy 对每个 fieldwork 依次 wait_for_flow 最多 30 秒，500 panel 时这一步会很慢；无效 study 在 StartStudy 中抛 ValueError，会被当作可重试错误而不是业务拒绝。
- rubric 未覆盖：若有人用 Dex 原生 StopFlow cancel fieldwork，CloseStudy 读不到 OUTCOME 会反复抛 RuntimeError；full study 也收不到通知。它自己的 controller 用的是会回报的 stop RPC。
- 没有失败项。
- 9/9
