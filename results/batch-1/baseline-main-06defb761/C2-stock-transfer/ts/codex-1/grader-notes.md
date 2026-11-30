# 90d4d4fb (ts) grader notes

- 整体：业务行为正确，设计和 31af12b8 同型：每个 stage 失败对应一个 UndoXxx（共用 abstract `Undo`），先重放不确定的 stage，再倒序撤销。所有结束都用 `forceComplete`，状态靠 transfer-status Attribute 区分。
- 最严重问题（不属 rubric）：`dexcli visualize` 失败。`otherSteps(...this.others)` 是动态 Step 列表（dynamic_step_target），Step 没有 `dex:group` / `dex:explanation`，Undo 子类经抽象基类注册，analyzer 认不出。
- 用 `forceComplete` 结束一个单线程 Flow 可以，但语义上 `gracefulComplete` 更贴切。
- 风险（不计分）：重放前向操作再撤销，如果那个 stage 是永久性拒绝，撤销会卡满 1 天后进入 UndoFailed。
- 可避免的指引：dex-sdk TypeScript 参考里静态 StepList 和 FDG `dex:explanation` 规则，可消除 visualize 失败。
- rubric 漏掉：FDG/visualize 结构不计分。

14/14
