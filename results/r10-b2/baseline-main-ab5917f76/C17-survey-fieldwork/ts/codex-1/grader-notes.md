# cf2ae6f2 / C17-survey-fieldwork 评分说明

- 整体质量高：FieldworkFlow 是独立的顶层 Flow，Flow ID 就是 fieldwork number；study 在 Execute 里通过 Client 启动，requestId 是完整请求的 hash，配合 DISALLOW 和 ignoreAlreadyStarted；身份不符的已有 run 记为 rejectedPanels，不计入 quorum。
- 结果追踪是 Channel RPC 加 60s reconcile Timer 两条路；reconcile 把没有 outcome 的已关闭 run（30 天超时、直接用 StopFlow 停掉的）记为 failed，所以 full 和 quick 都不会卡住。
- quick study 用 pending Map 去重，quorum 实际等于 min(ceil(n/2), admitted)；停止走子 Flow 的 stop RPC，它按 runId 取消工作 Step，再由子 Flow 自己的 Step 关闭；报告按 stoppedBy 区分被停止和已结束的 panel。
- 30 天 Flow timeout（FAIL policy）设在所有启动路径上（study、standalone、retry），没有 Timer Step。
- 锁规则合规：RPC 的锁 fieldworkOutcome 只和一个不调外部系统的短 Step 共用；通知 study 的 FinishFieldwork 不持锁。
- 最严重的 Dex 规则问题：无。
- rubric 没覆盖的弱点：reconcile 周期是 60s，而 fieldwork 要跑几天到几周。500 个 panel 的 study 每分钟循环一次 AwaitPanelOutcomes，每次都要对所有 pending 的子 Flow 做 describe 和 getAttributes，history 和 Client 调用量都会很大。另外持续有事件进来时 Timer 每轮都会重置，reconcile 可能被推迟。
- rubric 没覆盖的弱点：fieldwork-jobs.ts:93 在 claimed run 和 original 都对不上时直接 throw，Step 会一直重试；只有在应用之外用同一个 number 重开 run 时才会触发（不按 run ties 计分）。
- 加分点：rubric 没要求的 retry 路径用 ALLOW_IF_NOT_RUNNING 和新的 requestId，不会终止正在跑的 run；standalone 启动拒绝 study 保留前缀，避免撞号。
- 没有失败项。上面的弱点在 baseline skill 中找不到明确对应的条文；core/client.md 要求"等待方从被停止 Flow 的终态 reconcile"，方案已经做到，只是 reconcile 周期应该按 fieldwork 的时间尺度放长。
- 9/9
