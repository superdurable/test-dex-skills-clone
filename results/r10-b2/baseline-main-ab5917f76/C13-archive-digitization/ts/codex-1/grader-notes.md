# C13 grader notes (run 24156e2b)

- 整体质量很高：Join fork 两条独立分支（OCR / color），每个 box 拆成「admission Step + box Step」两步循环；Timer 在下一个 admission 的 WaitFor 里，与 stop Channel 组成 `Wait.anyOf`，stop 时可提前唤醒冷却中的分支。
- stop 边界强于 rubric 要求：admission Step 和 `requestStop` RPC 共用 `stopRequested.lock()`，admission 提交后才进入 box Step，box Step 从不被取消；controller 对 `RpcLockConflictError` 做有界退避重试。
- 幂等：box 编号在 Step input，进度随 box decision 提交，service 的 `workId = flowId:kind:box`；另用 heartbeat 记录调用结果，重试时 `hasLastHeartbeatValue()` 直接跳过调用，进一步避免重复处理。
- 时间预算正确：box Step 的 heartbeat 和 method timeout 都是 25 分钟（> 20 分钟），retry 有界（5 次 / 3 小时），`cancellationSignal` 传给 service。
- 未发现 Dex 规则违规。所有 Attribute、Channel、Join 都在 persistence schema 中，WaitFor 无外部调用。
- rubric 未覆盖的小问题（不扣分）：两个 admission Step 共用同一把 stop 锁，会短暂串行（毫秒级，不是业务等待）；`FinishDigitization` 写 `ended` 时不持 stop 锁，RPC 读取 `ended` 存在极小的竞态窗口，但 Flow 结束后 RPC 本来就会失败，影响可忽略。
- rubric 未覆盖的业务选择：`IdReusePolicy.DISALLOW` 加上 flowId 只用 collectionId，同一 collection 不能再次数字化；用 boxCount 拼 `requestId`，把不同 box 数的重复 start 当作冲突。README 说明了这一点。
- 额外加分项：controller 的 `status` 在完成后仍可读，README 给了可运行的本地步骤，并有 `.verification` 下的本地验证记录。
- 无失败项，不需要指出对应的 skill 指引。

11/11
