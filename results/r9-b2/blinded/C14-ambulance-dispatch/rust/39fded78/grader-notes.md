# 39fded78 / C14-ambulance-dispatch 评分说明

- 总体：业务行为完整正确。compile 与 visualize 均通过。首胜定位用 3 个 `LookupWithProvider` + `cancel_step`，Step 把 `context.is_cancelled()` 传给假服务；失败路由 `RecordLookupFailure` 只结束该分支；派车引用 `<flowId>:<station>:<crew>` 稳定；Attributes 都已声明，controller 能读。
- 最主要的偏离（不算规则违反）：五站"先到两个"没有用 Join 的 `fork`/`endBranch`/`for_branches(round, 2)`，而是自己写了一个计数器 `RecordCrewAnswer`，用 `ANSWERS` 锁 + Attribute 计数。按评分规则 2，这个替代方案持久、没有竞态、也不会重复生效，所以第 4-6 项判通过。但 skills 的 Patterns 表把"n of m 分支后继续"指向 Partial join（Join 会替应用计数，"The application keeps no counter"）。手写计数多了一跳加锁 Step，也多了 `STATIONS`/`ANSWERS`/`STATION_FAILURES` 几个状态。
- 第 3 项同样是替代方案：赢家在自己的提交里取消其他查询，location 由下一个 `AcceptLocation` 在 `LOCATION` 锁下先查后写。保证相同，只是不和取消在同一个 commit 里。provider 放在 `Location.provider` 里，没有单独的 Attribute。
- 多余设计：`WithdrawStationRequests` 又调了一次外部撤回接口。取消已经关闭了请求，这一步重复但无害（`graceful_complete` 会等它结束）。`STATUS` 由多个 Step 写，不过都在同一把锁下或是顺序执行，没有冲突。
- rubric 没覆盖的：三个 provider 全部失败、可用站点不足两个、派车最终失败，都用 `force_fail` 收尾并写了 status（不计分，属于合理补充）。另外有一个集成测试，验证超时重试不会重复派车。
- 客户端超时：假服务用轮询 `is_cancelled` 中断。代码没有说明真实适配器（Rust 阻塞 I/O）需要设置客户端超时（推荐项，不计分）。
- 应参考的 skill：`references/core/patterns.md#partial-join-and-reset` 的 cancelling variant（Join + `for_branches` + sibling cancel），可以去掉手写计数器和撤回 Step。

rubric: 10/10
