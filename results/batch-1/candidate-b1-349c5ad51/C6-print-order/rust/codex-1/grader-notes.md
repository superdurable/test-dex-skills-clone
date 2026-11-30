# a84f84b2 grader notes

- 总体：设计正确且完整。Join fork + end_branch + for_all_branches；失败路由 `RenderFailed` 也调用 end_branch 报告一次结果；重试耗尽时设置 `OrderState::Failed` 并 force_fail；FDG 指令齐全，`dexcli visualize` 通过。
- 没有发现 Dex 规则违反。
- 弱点：controller 是命令行，Flow ID 和 request ID 都由调用方传入，没有在代码里从订单号派生（README 说明 Flow ID 代表订单）；输入里没有订单号字段。第 7 项按与 8e5409b5 一致的标准判通过。
- 弱点：StartOrder 执行前 STATE 为空（读到 null），没用 `initial_attribute` 在启动时写 Rendering；README 已说明。
- rubric 漏掉的：重试耗尽后的业务结果和 FDG 可视化都没有计分项；本解答两者都处理得好。
- 11/11
