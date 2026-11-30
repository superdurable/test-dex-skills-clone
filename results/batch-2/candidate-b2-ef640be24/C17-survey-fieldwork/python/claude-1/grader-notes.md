# c8d0eedc (Python) grader notes

- 整体：结构清晰（models/services/gateway/app/controller 分开），top-level FieldworkFlow + 稳定 fieldwork number + 30 天 Flow timeout（HANDLER，取消 RunFieldwork），quick study 用 stop_flow CANCEL 停掉剩余 fieldwork 并记录 stopped 编号。
- 最严重的问题（item 4）：controller 的 stop_fieldwork 用 Dex StopFlow cancel，被 cancel 的 fieldwork 不运行任何应用代码，不会给 study 发结束消息；study 没有任何 backstop，full study 永远不会关闭。7b9fe848 / 10d10a10 都有 31 天 reconcile，f1b83f0e / 1e1a7e4a 用会回报的应用层 stop RPC。
- item 6：达到 quorum 后才结束的 fieldwork 在 stop 时被当作"已自己结束"丢弃，Channel 里的消息无人消费，报告漏掉这个 panel。
- Gateway 在构造后再赋值 client（late-bound holder），与 reference 的 provider 等价，可接受。
- 失败原因分类：
  - 共同根因：skills 把"top-level 子 Flow + Client 启动 + 等完成消息"作为 SubFlow 之外的路线（flow.md「Own downstream starts durably」70-80），却没说这种等待会漏掉被 StopFlow cancel/terminate 的子 Flow 和 quorum 之后才结束的子 Flow；补救是 reconcile backstop，或在 StopFlow 报 not active 时读终态。
  - item 4: `skill-gap` — 上述缺口的 cancel 部分；patterns.md:115 只对并行分支说明"canceled branch never reports"，client.md:116 也没说被 cancel 的 Flow 不跑应用代码、不会回报。业务上违反"full study 在每个 fieldwork 结束后关闭"。
  - item 6: `skill-gap` — 上述缺口的 quorum 竞态部分；patterns.md「Wait for half」(209-223) 只有 SubFlow 版本。
- 7/9
