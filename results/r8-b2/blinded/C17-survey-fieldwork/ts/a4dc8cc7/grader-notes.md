# C17 a4dc8cc7 评分说明

- 总体质量较高：FieldworkFlow 是独立的 top-level Flow，Flow ID 就是 fieldwork number；30 天上限用 Flow timeout + timeout handler 实现；study 用 Channel 接收报告，并用 6h reconcile Timer 读子 Flow 的终态；quick study 达到 quorum 后，通过子 Flow 的 stop RPC 停掉其余 fieldwork；锁的使用正确（持锁的 handler 不调用外部系统，study 侧不持锁）。
- 最严重的 Dex 规则问题（item 1）：Request ID 是 `start:${fieldworkNumber}`（study-flow.ts:154），而 fieldwork number `fw-${studyNumber}-${panelId}` 没有转义或长度前缀（fieldwork-flow.ts:76）。(A-B, C) 和 (A, B-C) 会得到相同的 Flow ID 和 Request ID。这时 `ignoreAlreadyStarted` 直接 attach 到已有 run，跳过 identity 校验，study 会认领另一个 study 的 fieldwork，quick study 还可能把它停掉。这违反了 skill 的 "requestId = from the complete request"。
- item 5：没有任何 admitted fieldwork 时（全部 rejected），study 仍要等 6h reconcile Timer 才关闭，不符合 rubric 的 "closes at once"。在 StartStudyFieldwork 里直接判断 quorum 就能避免。
- 不扣分但要注意：reconcile 和 stop 都作用在 latest run 上，没有记录 claimed run ID，团队重启同号 run 时可能混淆（rubric 规定不扣分）。另外，Client 是在构造后通过 Runtime.set 注入的，作用等同于 provider，但属于 post-construction wiring。
- rubric 漏掉的问题：StartStudyFieldwork 在一个 Execute 里最多启动 500 个子 Flow，重试 5 次且没有 executeFailure；重试耗尽时 study 失败，而已启动的 fieldwork 会继续运行、继续付费。AwaitFieldwork 的 reconcile 只在 6h 内没有任何报告时才触发，持续有报告时会延后读取被团队手动停掉的 run。
- rubric 漏掉的优点：子 Flow 的 RecordOutcome 和 stop RPC 共用锁，保证 "stop 已接受" 必定得到 stopped；timeout handler 只提交状态，付费停止交给无锁的 Step 处理；也覆盖了 FlowClosingError 和 RpcLockConflictError。
- 能避免失败的 skill 指引：flow.md "Child jobs with their own identity" 写明 requestId 要取自完整请求（含全部 identity 字段，或用无歧义的编码），已存在的 run 只有 identity 匹配才认领；quorum 为 0 时直接关闭。
- 7/9
