# af9888d0 / C13-archive-digitization 评分说明

- 整体质量较高：GoToMany 分出 OCR 和 color 两条独立分支，每条分支按 Reserve -> 处理 -> Pause 循环，一次 Execute 处理一个箱子；箱号放在 Step input 里推进；用 graceful_complete 让两条分支都结束后 Flow 才完成。
- 停止机制做得比参考答案更严：ReserveOcr/ReserveColor 是准入 Step，和 RequestStop RPC 共用 STOP 锁（src/flow.rs:56,90,162），不用 cancellation，正在处理的箱子不会被切断。
- 最严重的 Dex 规则问题（第 11 项不通过）：箱子 Step 没有设时间预算。RecognizeBox/CorrectBox 没有 StepOptions，heartbeat timeout、method timeout、retry total duration 都是默认值。README 也写明 "Handler retries use SDK defaults"。
- 方案用 RecognizeBox 的 300 秒 WaitFor Timer（src/flow.rs:115,187）来模拟 5-20 分钟的服务处理。这把外部服务的处理时间搬进了 Dex 的等待，换成真实服务时，Execute 里的长调用会碰上默认的短 heartbeat timeout。另外每个箱子都会多等 5 分钟，模型与生产形态不一致。
- 按 skill 来看：dex-app-builder/SKILL.md 的 "Long-running Steps set their time budget"（要求设 heartbeat timeout 或 heartbeat、method timeout、显式 retry total duration），以及 "Tests keep real durations" 和不为演示改写业务时长的原则，照做就能避免这个失败。
- rubric 没覆盖的地方（扣分点）：RequestStop 持锁时，controller 遇到 lock conflict 不会重试（src/main.rs:62），只在 README 里让用户手动重试。最后一个箱子的完成状态和 stop 是分别记录的，这个没问题。
- rubric 没覆盖的地方（加分点）：start 带 request_id 和 IdReusePolicy::Disallow，可以重复提交；还限制了箱子数在 1..=2000 范围内；README 写清楚了供应商必须支持幂等 key，暂停只在单次 run 内保证的前提假设也写明了。
- 客观检查：compile pass，visualize pass。
- 10/11
