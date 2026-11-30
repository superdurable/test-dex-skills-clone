# be8f6e9b / C18-translation-accounts 评分笔记

- 总体质量：较高。三个 Flow（`TranslationFlow`、`VendorAccountFlow`、`TranslationSubmissionFlow`）结构清楚，25 个固定 slot 控制并发，`closeIntake` 用 shutdown token 让空闲 slot 结束，最后一个 slot `forceComplete` 结束 run；`Translate` 的 method/heartbeat timeout 都是 7 h，重试有上限，也传了 `AbortSignal`。服务日志 50 次 applied，没有重复 apply，也没有一个 business key 带多个 reference。编译通过；`job.json` 里 `dexcli visualize` 的结果是 `error`，按 fail 记。
- 最严重的 Dex 规则问题：500 等待上限靠 `ledger` Attribute 里的 `waiting` 计数器（`account-flow.ts:218`），由 worker Step 加减，没有读 Channel size。RPC 不需要 load 就能读到 Channel size（skills `core/channel.md`），按 rubric 第 3 项判 fail。它在同一把 lock 下更新，偏差不大，但 Step 永久失败时消息已经被消费、计数没减，会漂移。
- 其他问题（rubric 没覆盖）：
  - `AwaitTranslation` 和 `TrackSubmission` 都是不设上限的 WaitFor Timer + self-`GoTo` 轮询，后者每 10 s 一轮，跟着文档跑完全程，一个 6 h 的翻译会产生上千个 Step execution，history 很重。按 skills Polling pattern，应该改成 SubFlow 等待或有上限的轮询。
  - `app.ts:44-51` 先 `worker.start()` 再创建 Client；重启恢复时 Step 拿到的 `getClient()` 是 `undefined`，只能靠重试兜住。skills 要求 Worker 启动前就把 Client 放好。
  - 账户 Flow 的启动输入里没有文档，start 之后再调 RPC；不丢文档靠的是 submission 的持久重新提交，可以接受。
  - 好的一面：关闭时还在等待的文档由长期运行的 submission Flow 负责，会自动重新提交，没有丢失；vendor key 来自文档；operator 的 retry/stop 都做了（不计分）。
- 怎样能避免失败：照 skills `core/channel.md`「RPCs always receive Channel sizes」和 back-pressure pattern，在 `admit` 里用 `queue` 的 Channel size 判断 500。
9/10
