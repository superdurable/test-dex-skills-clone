# 85ae37fa grader notes (C6-print-order, rust)

- 总体：并行核心正确且简洁（Join fork + end_branch + for_all_branches，branch 输入有界，时间预算 600 s/610 s/1 h 完整）。
- 最严重问题（item 6 失败）：状态只靠 ORDER_STATE Attribute，start 时置 rendering，只有成功路径写 ready。RenderPhoto 没有 execute-failure 路由，题目明确的"重试最多一小时"耗尽后 run 失败，但 ORDER_STATE 仍是 rendering，staff 永远看到"还在渲染"。controller 也没有 describe run 来区分 open 与 failed。其余 5 个 run 都写了终态 failed 或保持 run 打开，只有本 run 有此问题。
- item 6 原因分类 agent-slip：dex-app-builder/references/core/client.md:47 写明 Attribute read "Not a wait, not a status ... DescribeFlow for status"，error-handling.md:130 也把 run status 指向 DescribeFlow；照做（describe run 或在失败路由里写 failed）即可避免。
- 次要：SchedulePhotos 校验失败 force_fail 时同样保留初始 rendering（controller 已预先校验，实际不可达）。
- rubric 未覆盖：订单号不在 Order 输入里，只作为 Flow ID 传入，summary 也不带订单号；可接受。
- rubric_passed/rubric_total: 10/11
