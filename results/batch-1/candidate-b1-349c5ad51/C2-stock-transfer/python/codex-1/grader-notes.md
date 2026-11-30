# aa4cff7f (python) grader notes

- 整体：业务行为正确，visualize 通过，Step 都有 `dex:group` / `dex:explanation`。设计与“按失败 stage 中转到 Reverse”的方案一致：XxxFailed 携带 `Recovery(request, uncertain_stage)`，Reverse 先用原 reference 重放不确定的 stage，再倒序撤销。
- Dex 规则：未发现违规。
- 风险（不计分）：重放前向操作再撤销，如果那个 stage 是永久性拒绝，撤销会卡满 1 天后进入 RecoveryFailed，已完成的 stage 不会被撤销。
- controller 用请求内容的 sha256 作 request_id，同一 transfer ID 换内容会被 Dex 拒绝，行为合理。
- 工作区里留下了 `.dex/data` 本地数据（dev server 存储），不影响评分。
- rubric 漏掉：Step 名 `Reverse`、`Arrival` 较泛，但符合领域命名的最低要求。

14/14
