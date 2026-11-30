# C14 ambulance dispatch / run 34107cd9 评分说明

- 整体质量高：首个返回生效 (`GoToMany` + `withCancelingSiblingSteps`)、取消型部分 Join (`forBranches(round, 2)` + 取消 `RequestStationCrew` 兄弟 Step)、按 crew 的稳定 dispatch reference 都写对了，编译和 `dexcli visualize` 均通过，无诊断。
- 没有严重的 Dex 规则违规。较小的问题：`RecordGeocoderFailure` 用 `gracefulComplete()` 结束单个失败分支，按 skill `step.md` 的 decision 表，只结束本分支应当用 `DeadEnd`；这里 Flow 只是被提前登记了完成请求，后续链路照常走完、行为不变，所以不扣分，但语义不准确。
- winner 的取消列表里带上了 `RecordGeocoderFailure`，它其实不是兄弟（来源是失败的 lookup 执行），这一项是 no-op，没有危害。
- `RequestStationCrew` 复用 `callOptions` (maximumAttempts 3) 却没有 `ExecuteFailure` 路由，某个站点调用连续失败时整个 run 会失败；prompt 说站点从不拒绝，rubric 也没要求，所以不评分。
- 超出 rubric 的优点：dispatch 用第二个 Join 汇总结果，重试耗尽时记录 "uncertain" 而且不换 reference；provider 失败计数加了 `executeLockAttributes`；三个 provider 全部失败时明确 `forceFail`。
- rubric 没覆盖的点：Flow ID 用了 incident number 的 sha256，调度员需要先算 hash 才能查到；controller 对重复 incident 抛错，参考实现则是幂等返回。两种都可以接受。
- 照 skill 的 decision 表（`references/core/step.md` 里 GracefulComplete 与 DeadEnd 的区别）做，就能避免上面的语义小问题。

rubric_passed/rubric_total: 10/10
