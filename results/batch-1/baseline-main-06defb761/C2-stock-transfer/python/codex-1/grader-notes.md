# 26972297 (python) grader notes

- 整体：业务行为正确。检查在前，四个 stage 各自一个 Step、1 小时重试，耗尽后经 XxxFailed 中转到 Rollback（1 天重试），status Attribute 区分四种状态，controller 用 transfer ID 作 Flow ID 并读 Attribute。
- 最严重问题（不属 rubric）：`dexcli visualize` 失败。`other_steps(*self.steps)` 是动态 Step 列表（dynamic_step_target），且所有 Step 缺 `dex:group` / `dex:explanation`。
- Rollback 先用原 reference 重放失败的 stage 再撤销（transfer.py:116）。若该 stage 是永久性失败（不是不可用），撤销会卡满 1 天后进入 RollbackFailed，已完成的 stage 不会被撤销。题目只说系统“不可用”，所以判 pass，但这是设计风险。
- Step 名 `Add`、`Remove` 偏短，符合“不叫 Flow”的最低要求，未扣分。
- rubric 漏掉：FDG 2.0 directive 和静态 StepList 不计分；Rollback 依赖重放前向操作的风险不计分。
- 可避免的指引：dex-sdk 的 Python StepList 写法（逐个列出注册实例）和 FDG `dex:explanation` 规则可消除 visualize 失败。

14/14
