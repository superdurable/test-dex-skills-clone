# C17-survey-fieldwork / c5783ed5 评分笔记

- 整体：设计扎实。`FieldworkFlow` 是 top-level Flow，Flow ID 就是 fieldwork number；study 在 Step 的 Execute 里用稳定 RequestID（完整请求的 sha256）加 `IgnoreError` 启动它。rejected 单独记状态；有 30 天 Flow timeout；run-checked 的 `StopFieldwork` RPC 通过自己的 Step 结束 run；report 存在 Attribute 里。没有锁内调用 Client 或外部系统，WaitFor 也没有副作用。
- 最严重的问题是活性缺陷：团队对已认领的 run 做了 `StopFlow`（或 run 到 30 天超时），又在下一次 2 分钟 reconcile 之前用同一 number 重启。此后 `AwaitFieldwork.reconcile`（study.go:329-331）和 `stopAttempt`（fieldwork.go:292-294）一发现 latest run 和认领的 run 不一致就报错。默认 4 小时 Execute 重试预算耗尽后，study 直接失败，不写 report。第 4、5、6 项因此判 fail。
- 这不属于 rubric 豁免的 run-tie 选择："跟 latest run"和"只认 claimed run"两种选择都能关闭 study，这个实现两种都不是，只会报错卡住。按 run ID 用 `SearchFlows` 读 claimed run 的终态，或者在不一致时改读 latest run，都能避免。
- controller 的 `RetryFieldwork` 要求 study 先记下结果才能重试，这只在本 controller 内有效。题目说团队在自己的系统里重试，所以不能算设计层面的保证。
- 次要问题：full study 只要有一个 rejected，或 quick study 的 admitted 不足 ceil(n/2)，`PublishReport` 就会 `ForceFail`（study.go:459-461）。report 已经先写入，所以第 4、7 项不扣分，但 study 的终态会误导人。
- objective 的 visualize 记为 fail，这是 harness 扫到了 workspace 里解压出来的 `.local/dex-reference/.../attribute_sync_payload_encryption_integ_test.go`，不是解决方案的代码。`process/fieldwork.go` 和 `process/study.go` 都通过，只有一个 `lock_requirement_not_declared` warning。workspace 里还留着 Dex 源码 tarball 和多份 dev 运行数据，交付不够干净。
- rubric 没覆盖到的优点：分批 fork/join 限制了并发 Step 数；report RPC 用每个 run 的 RequestID 去重；按 panel.RunID 过滤 report，并且每个 panel 只记一次。
- 本该遵循的 skill 指引：flow.md#child-jobs-with-their-own-identity 要求 study 能观察每个 child 的终态。reconcile 应该按认领的 run 读终态，或者明确跟随 latest run，不能遇到 run 变化就报错。
- 6/9
