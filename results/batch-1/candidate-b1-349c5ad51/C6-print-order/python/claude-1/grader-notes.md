# 9559cfc6 评分笔记（Python）

- 整体质量：高。与参考答案几乎同构（StartRendering / RenderPhoto / PackOrder + Join），Flow ID 为 print-order-<order_id>，状态与汇总存 Attribute，重试耗尽进入 RenderGaveUp 并 force_fail，订单有明确终态 "failed"。
- 最严重的 Dex 规则问题：无。visualize 仅一个 warning `start_input_unresolved`（PhotoSpec 定义在另一个文件，Dex Web 无法生成启动表单），不影响正确性。
- 小问题：RenderGaveUp 直接 force_fail 整个 run，会让其他仍在渲染的照片被中止；但此时订单已不可能 ready，可以接受。async execute 里调用同步函数（注释已说明）。controller 的 start 未处理 FlowAlreadyStartedError。
- rubric 未覆盖：重试耗尽后的订单终态（本 run 处理得当）。
- 可避免的失败：无 rubric 失败。

11/11
