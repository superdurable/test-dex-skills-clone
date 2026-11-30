# C17 / ab1283c7 评分笔记

- 整体质量：结构清晰、简洁。`FieldworkFlow` 是独立的 top-level Flow，Flow ID 即 fieldwork number；study 在 Execute 里用稳定 Request ID 启动子 Flow，30 天 Flow timeout + HANDLER（停 panel 后 `forceComplete`），用 report RPC 走 Channel 快速路径 + 60s reconcile 读子 Flow 状态，quick study 达到 ceil(n/2) 后逐个调 panel stop 并发 stop RPC。WaitFor 里没有外部调用，也没有锁。
- 最严重的 Dex 规则问题：`app.ts:22-25` 在 `FlowAlreadyStartedError` 时直接 `describeFlow` 拿最新 run 并「join」，没有比对已存的业务身份（`fieldworkInput` 已存在 Attribute 里但从未比较）。别人用同一个 fieldwork number 启动的 job 会被当成本 study 的 fieldwork 跟踪、计数、甚至被 stop；没有 rejected admission 状态。fieldwork number `FW-<studyNumber>-<panelId>`（`types.ts:51`）无长度前缀，(`A-B`,`C`) 与 (`A`,`B-C`) 会撞号，更容易触发这个问题。
- 次要问题（不扣分）：子 Flow 在 panel failed 时以 completed + outcome `failed` 结束，而非让 Flow 失败；业务上等价，按 item 2 放过。reconcile 时团队 `StopFlow` 的 run 被记为 `failed` 而非 stopped/canceled；最新 run 与登记 run ID 不同但已 completed 时也记为 `failed`（属于 run tie，按规则不计分）。
- 次要问题：`StartAllFieldwork` 在一个 Execute 里串行池化启动最多 500 个子 Flow 并心跳，可行但一次失败会重放全部启动（靠 Request ID 去重，结果正确）。
- 服务日志：`FW-X-1` 两次 applied 是控制器直接 start -> stop -> retry 产生的新 run（reference 含 runId），符合 panel 语义，不是重复副作用。
- objective：compile pass；job.json 中 visualize 为 `error` 且无诊断信息，记为 fail（可能是 harness 侧问题）。
- rubric 遗漏：未单独考察 fieldwork number 的无歧义编码；未考察 panel failure 时子 Flow 应 fail 还是 complete。
- 可避免失败的 skill 指引：`dex-app-builder/SKILL.md` 第 413 行（Child jobs tracked by their own number）与 `references/core/flow.md#child-jobs-with-their-own-identity`：「When anything else can start the child's Flow ID, the parent claims an already-started run only when its stored business identity matches」；以及 SKILL.md 第 226 行关于 already-started 后只能靠 starter 存的初始 Attribute 识别请求。

8/9
