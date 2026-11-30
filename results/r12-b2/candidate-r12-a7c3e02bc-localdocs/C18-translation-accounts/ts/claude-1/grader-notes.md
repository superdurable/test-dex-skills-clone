# C18 bc811974 评分说明

- 总体：质量较高。设计与参考不同但正确：翻译任务本身就是 top-level `TranslationJob` Flow（Flow ID 即提交号/翻译号），由它自己把 job ID 报给账户队列；账户的 25 个固定 slot 用 `grantSlot` RPC 放行、靠 `jobFinished` ChannelMap 回报释放 slot，上限和占满都成立。compile 与 visualize 均通过（仅 1 个 `start_input_unresolved` warning）。
- 关闭流程完整：`closeIntake` 与 `admit` 同锁；worker 在锁下检查关闭标志；25 条 `shutdownWake` 配合 `AnyOf(queue, wake)`（队列在前，非贪婪消费）让空闲 worker 结束；已排队文档通过 `returnDocument` 退回到各自的 job Flow 保留；`AwaitWorkersEnded` 等 25 个 worker 结束后 `gracefulComplete`。
- 重开竞争正确：`ignoreAlreadyStarted` 只匹配自己的 requestId（SDK 1.45.16 `options.d.ts:548-561`），别的文档抢先启动时得到 `FlowAlreadyStartedError` 并回到 RPC 路径；vendor key 是文档级 job Flow ID，不存在 SubFlow ID 跨 run 复用问题。
- 最严重的 Dex 规则问题：用 Timer 轮询循环代替 Step retry 和事件。`AwaitJob` 在每个忙碌 slot 上每 60s 循环一次（`vendor-account-flow.ts:125-137`），4 小时的翻译约 240 次 Step 执行，常年运行的账户 Flow 历史持续膨胀；被拒文档用固定 30s/2s 的 `BackOff` Step 重报（`translation-job-flow.ts:63,95-104`），关闭期间（可能持续数小时）每个新文档每 2s 产生两次 Step 执行；退回的文档在 `AwaitReopen` 每 30s `describeFlow` 一次，可能一直轮询下去。按 skills `patterns.md` 的 Back pressure（被拒时返回 error，交给 Step retry policy 指数退避），以及 flow.md 的“子 Flow 通过父 RPC 回报”规则（只把 reconcile 当兜底，间隔放长），就能避免这些问题。
- 次要问题：`TranslationController.start` 在 `worker.start()` 之后才创建 Client（`controller.ts:27-43`），重启后恢复的 Step 可能先拿到 `undefined` Client 而失败重试；应在 Worker 启动前绑定好 Client。`FinishJob` 在同一个 Step 里写结果又调用父 RPC，skills 建议把结果 Step 和回报 Step 分开。
- 退回的文档不会自己重开账户，只等新文档来重开（`translation-job-flow.ts:20,72`）。这比参考更贴合“关闭后再送来的文档才重开”，但如果该账户再也没有新文档，这些文档会无限期等待。rubric 只要求文档不丢，没有覆盖这一点。
- rubric 漏检：没有评轮询循环对长生命周期 Flow 历史的影响和重报间隔是否退避；也没有评 Client 的绑定时机。好的一面：rubric 没有奖励额外的翻译查询、停止和重试操作，以及停止 job 后由 reconcile 回收 slot。
- 9/9
