# b299ed18 (Python) grader notes

- 整体正确但结构偏冗长：每个阶段各有 BeginUndo/Undo/UndoFailed 三个 Step，共 17 个 Step；FDG 分组标签直接用类名（"WriteDispatch"）。
- 四个阶段独立 Step、1 小时重试，失败路由经 BeginUndo* 进入从失败阶段开始的逆序 Undo 链，每个 Undo 24 小时重试。
- 语义瑕疵（未扣分）：BeginUndo* 在补偿开始前就把状态设为 `failed`（detail 写 "Reversal in progress"），运营在补偿完成前就看到 failed；prompt 要求补偿后标记失败，但 rubric 第 6、9 项只要求最终可读的 failed 状态且四种状态可区分。
- 失败结束用 `graceful_complete` + 状态 failed，运行本身显示 completed；rubric 接受此方式。
- 引用 `<flow_id>:<stage>` 与 `<flow_id>:undo:<stage>` 稳定、互不相同；Flow ID 直接用调用方 transfer ID（rubric 接受）。
- 没有发现 Dex 规则违规。无失败项，无需归因。

14/14
