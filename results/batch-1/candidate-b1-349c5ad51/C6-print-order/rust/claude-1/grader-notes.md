# bda9b27d grader notes

- 总体：最接近 reference 的解答。Join fork + end_branch + for_all_branches，失败路由 `RecordRenderFailure` 也报告一次结果，重试策略与 reference 相同（10s、x2、5 min 上限、1h），Flow ID `print-order-<order_id>` 与 reference 一致，FDG 指令齐全，`dexcli visualize` 通过。
- 没有发现 Dex 规则违反。
- 小问题：controller 只用 Attribute 读状态和 summary，demo 用 `thread::sleep` 轮询（main.rs:60-67），没有用 wait-for-result 调用；rubric 允许 Attribute 读，所以通过。
- 小问题：重试耗尽时 PACKING_SUMMARY 也被写入（含 Failed 结果），但 controller 只在 Ready 时返回 summary（controller.rs:50），对员工可见行为正确。
- rubric 漏掉的：重试耗尽后的业务结果（这里为 RenderFailed + force_fail）和 FDG 可视化都没有计分项；本解答都处理得好。
- 11/11
