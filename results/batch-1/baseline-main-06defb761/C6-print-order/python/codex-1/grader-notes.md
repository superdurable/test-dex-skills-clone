# 26bfe62f 评分笔记（Python）

- 整体质量：高。Join fork + end_branch + for_all_branches 的标准设计，每张照片独立重试 1 小时，重试耗尽后 RenderFailed 仍 end_branch，订单以 'failed' 结束而不是永远挂起。
- 最严重的 Dex 规则问题：无业务层面的违规。visualize 报 error `dynamic_step_target`（photo_order.py:115）：fork 的 builder 通过 `self._builder` 静态方法生成，分析器无法解析，导致 RenderPhoto/RenderFailed 被标为 unreachable，FDG 2.0 图无法生成。
- 小问题：失败路径 `graceful_complete('render failed')` 输出类型与成功路径（PackingSummary）不一致；controller 和 StartRendering 重复校验 1..200。
- rubric 未覆盖：visualize 能否通过（分析器对 fork builder 形状的要求）；重试耗尽后的订单终态。本 run 在终态处理上优于只 dead_end 的方案。
- 可避免的失败：若按 dex-sdk python 参考里 "Then run `dexcli visualize SOURCE --schema-version 2.0`" 的要求在交付前跑一次 visualize，并改用模块级 builder 函数，即可消除分析器错误。

11/11
