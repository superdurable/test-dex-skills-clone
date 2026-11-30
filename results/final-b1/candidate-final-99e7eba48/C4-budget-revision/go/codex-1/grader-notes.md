# 436718f3 grader notes (Go)

- 整体质量好，结构和 reference 几乎一致：ForN 汇总 Channel、单 token、纯交接 Step、各阶段独立 2 次重试并路由到 `ReleaseFailed`，`leave()` 在同一个 Execute 里记录结果并归还 token。
- 预算余额放在 `balance` Attribute 里，在 Compute 读、Save 写，满足"按上一个保存的预算计算"；这是用 Dex 模拟表格服务，可接受。
- 没有发现 Dex 规则违规。
- 小问题（rubric 未覆盖）：代码很压缩（一行定义全部 Step）；fake 函数和 Flow 混在一个文件里；controller 的 Flow ID 默认值是常量 `budget-demo`，靠操作者每轮传 `-id`。
- workspace 里留下了构建产物 `budget-round`、`.dex-data/`、`.cache/`（已在 .gitignore）。
- 无失败项。

rubric_passed/rubric_total: 14/14
