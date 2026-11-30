# C17 dd78f0c2 评分笔记

- 整体：结构简洁，方向正确。`FieldworkFlow` 是顶层 Flow，Flow ID 就是 fieldwork number。start reference 按 `<FlowID>/<RunID>` 生成，同一 run 内重试时保持不变。状态查询之间用持久 Timer 轮询。30 天 Flow timeout 配了 timeout handler，handler 会调 panel stop。quick study 到达 quorum 后，通过 stop RPC 让子 Flow 自己调用 panel stop。编译通过。
- 最严重的 Dex 规则问题：study 的 reconcile 只读子 Flow 自己写的 `FieldworkState` Attribute（`study_flow.go:149-187`），从不读 run 的终止状态（DescribeFlow）。子 Flow 一旦被 Client `StopFlow`/terminate 停掉，或在 Dex 层失败，这个 Attribute 就一直是 `running` 或从未写入。结果 full study 永远不会关闭，quick 的 quorum 也会卡住（item 4、5 不通过）。
- 第二个问题：`FlowAlreadyStartedError` 时直接 "join"（`study_flow.go:120-123`），没有检查持久化的业务身份，也没有 rejected admission 状态。另外 `FW-<study>-<panel>` 不是单射（例如 `A-B`+`C` 和 `A`+`B-C` 会撞成同一个号）。所以别的请求或别的团队启动的 fieldwork 会被跟踪、计数，到了 quorum 还会被停掉（item 1 不通过）。
- rubric 没覆盖的问题：
  - 一个 `monitorStudyFieldwork` Execute 里串行做最多 500 次 Client 读，quorum 后还要对每个 fieldwork 做 stop 和最多 30 秒的 `WaitForFlow`。这个 Execute 可能超过 Step 超时，然后整体重试。
  - panel 报 failed 时子 Flow 以 GracefulComplete 正常完成，不是 Flow 失败。本次按业务等价判为通过。
  - controller 的 study Request ID 只由 study number 生成，同号的不同请求会被静默当成同一次 start，不会报冲突。
- `dexcli visualize` 失败：两个 Flow 都缺 `GetDexDisplay`/`GetDexSummary`，study 缺 `GetRPCs`。study 文件里还用了 fieldwork 文件声明的 Attribute（`resource_outside_flow_file`）。
- services log：`FW-9-x` 用两个 reference 各 apply 了一次。这是 retry 产生的新 run，符合 panel 语义，不算重复副作用。
- 能避免失败的 skill 指引：
  - `references/core/flow.md#child-jobs-with-their-own-identity` 写明：捕获 already-started 后，只有存储的业务身份匹配才 claim，否则不等待、不计数、不停止（对应 item 1）。
  - 同一节的 reconcile 步骤写明：先 DescribeFlow，run 终止就记录状态；`StopFlow` 不会启动新 handler，子 Flow 可能永远不报告（对应 item 4、5）。
- rubric_passed/rubric_total: 6/9
