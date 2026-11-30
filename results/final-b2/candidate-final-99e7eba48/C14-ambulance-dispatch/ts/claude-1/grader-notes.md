# 9c97705e (TypeScript) grader notes

- 整体质量高，最接近参考设计：站点部分是 Join fork 加 `forBranches(round, 2)` 加 `withCancelingSiblingSteps`；provider 和站点调用都拿到了 `context.cancellationSignal`。
- 三个 provider 各用一个 Step type，属于 rubric 接受的替代方案。winner 不在自己的提交里写 Attribute，而是 `goTo(RecordGeocodedLocation)`，在加锁的下一 Step 里写，还带"先到先写"守卫。比参考设计晚一个提交，保证相同，判为通过。
- 小隐患：`ReportStationUnreachable` 用一个不带 crew 的结果结束分支。它若在前两个里，只会派出一辆车，其余请求被撤回。重试总时长约 35 分钟，实际不太可能排进前两个。
- 没有失败项。
- rubric 没覆盖：失败的站点也计入"两个回答"的问题。

10/10
