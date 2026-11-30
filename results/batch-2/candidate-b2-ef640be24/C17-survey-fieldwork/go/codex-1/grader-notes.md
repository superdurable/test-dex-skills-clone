# f1b83f0e (Go) grader notes

- 整体：设计正确但代码粗糙（一个 flow.go 放两个 Flow，visualize 因 multiple_flows 失败，check.sh 用 --flow 可过）。top-level FieldworkFlow + 稳定 ID + 30 天 Flow timeout + 结束后 RPC 通知 study，study 用 Channel 循环收集。
- quick study 达到 quorum 后对未结束的 fieldwork 发应用层 StopFieldwork RPC，fieldwork 自己以 stopped 结束并回报；study 等所有 outcome 到齐才关闭，竞态里提前结束的 panel 也会进入报告。这比 7b9fe848 / c8d0eedc 更稳。
- fieldwork 的"运行"用 5-9 秒 Timer 模拟，panel 调用在 Execute；失败用 status failed 正常完成，不是 Flow 失败（rubric 视为可接受）。
- rubric 未覆盖：如果有人用 Dex 原生 StopFlow cancel 某个 fieldwork（而不是它提供的 stop RPC），不会通知 study，full study 会一直等；HandleTimeout 用 GoTo + GracefulComplete，是否真正结束要看其他 Step 是否结束（这里模拟只有几秒，不构成问题）。
- 没有 Dex 规则违规；没有失败项。
- 9/9
