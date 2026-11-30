# 4260cbcc (rust) grader notes

- Flow 设计正确：Join fork / end_branch / for_all_branches，branch 输入有界；重试耗尽经 RecordRenderFailure 报告 None，PackOrder 写 Failed 并 force_fail，不会错误显示 ready。
- 一个 Attribute（tagged enum OrderState）同时给出状态和 summary，读取一次即可，设计简洁。
- RenderPhoto 显式 600 s method/heartbeat timeout + 3600 s total_duration，符合 dex-app-builder/SKILL.md:158。
- 控制器小问题（rubric 未覆盖）：main.rs:69-71 设了 request_id 但没设 ignore_already_started，README 说「用同一 request ID 重试」，实际重试会抛 FlowAlreadyStarted；skills 和 StartFlowOptions 文档都说两者要一起设。
- 输入 Order 不含订单号，订单号只作为 Flow ID；可接受。
- rubric 项无失败。

rubric: 11/11
