# C17-survey-fieldwork / 7b7cae5c 评分笔记

- 整体质量较好：`Fieldwork` 是独立的顶层 Flow，Flow ID 只由 fieldwork number 派生（sha256），由 Study 的 Execute 用稳定的 Request ID 加 `ignoreAlreadyStarted` 启动；panel start 用 run ID 当 reference，状态查询用 durable Timer 循环，30 天 Flow timeout 的 handler 会唤醒 Step 去调 panel stop。WaitFor 里没有外部调用，也没有锁规则问题。
- 最严重的 Dex 规则问题：Study 的 reconcile（`TrackFieldwork`）只通过 `getState` RPC 读子 Flow 自己的 `status` Attribute（study.ts:177），不读 run 的终态。fieldwork 团队用 StopFlow 停掉 run 时，子 Flow 不再执行任何代码，Attribute 一直是 `running`，于是 full study 永远不关闭，quick study 的 quorum 也可能卡住（item 4、5 失败）。
- 被拒绝的 admission（identity_conflict）被记成 `failed` 发到 results Channel（study.ts:131），既算作 ended，又计入 quick quorum（`ceil(n/2)` 而不是 `min(ceil(n/2), admitted)`），item 1 和 item 5 失败。
- rubric 没覆盖到的地方：
  - 好的一面：stop 走子 Flow 的 `requestStop` RPC，再由 `StopPanel` 调 panel stop，panel 付费确实会停；`StopPanel` 在 start 未确认时还补发一次同 reference 的 start，用来消化提前到达的 stop。
  - 不足：fieldwork 的 panel 失败是用 `forceComplete` 带 failed 输出结束的，Flow 本身不失败（这里按业务结果算通过）；`StartFieldwork` 在 ID 被一个已过保留期的旧 run 占用时会一直抛错重试。
- 能避免这些失败的 skill 指导：`dex-app-builder/SKILL.md` 第 294 行 "A child can close without running its own reporting code ... the parent of a top-level child must read it"（应读 run 的终态，例如用 DescribeFlow 或 SearchFlows 看 status，而不是只读子 Flow 自己写的 Attribute）；以及 `flow.md#child-jobs-with-their-own-identity` 里的 claim/reject 规则（rejected admission 单独记录，不计入 quorum）。

6/9
