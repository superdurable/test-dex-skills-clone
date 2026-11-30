# 877738da (TypeScript) 评分笔记

- 结构贴近参考答案：10 个 `TakeSheet` 槽位，`progress` 计数器加锁，归零时用 `forceCompleteIfChannelsEmpty`；提交 RPC 锁 `admission` 并检查 Channel 大小；控制器完整，有锁冲突退避。
- 最严重的 Dex 规则违反：`GradeSheet` 在 Execute 里等阅卷任务（最长约 1 小时），却声明了 `progress` 的 execute 锁。锁一直持有到方法结束，所以所有 `GradeSheet` 和 `TakeSheet` 都排在它后面。例如槽 1 的任务跑 60 分钟、槽 2-10 一分钟就完成，后面 59 分钟里只有 1 张答卷在阅，9 个槽空着，而答卷在排队。
- 正确做法：等待放在不加锁的 Step（或用 SubFlow/回调 Channel），计数更新放在后面一个持锁的短 Step。
- rubric 遗漏：rubric 第 3 条只看并发上限，没有明确写“持锁跨越长等待”这种会把并发压到 1 的情形；本次按“10 个槽位都要用上”判失败。
- 3: agent-slip — `dex-sdk/references/core/attribute.md:48` 明确写了 "Do not hold a lock across a long wait; commit the locked change in a short following Step."，`core/step.md:138` 也说明锁持有到方法调用结束。
- 8/9
