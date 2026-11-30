# C16 e547ac0f 评分笔记

- 总体：业务设计正确。每个 meter 一个 Flow（`meter-<id>`），唯一消费者 `NextReading` 用 `for_one()` 按序取 Channel，`LeakCheck` 用 `force_complete_if_channels_empty` 带 fallback 收尾，两个服务调用都在 Execute，consumption reference 用 `meter_id:sequence`。services log 显示 153 次 applied，`applied_more_than_once` 为空。
- controller 先 start 后 RPC（rubric 写的是先 RPC）。start 带 `ALLOW_IF_NOT_RUNNING`、从 reading 派生的 `request_id` 和 `ignore_already_started`；SDK 文档确认 request ID 不同时仍抛 `FlowAlreadyStartedError`，所以不会吞掉 reading，保证相同，按等价替代判通过。代价是 burst 期间每条 reading 多一次被拒的 start。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败。4 个 Step 都缺 `dex:group` / `dex:explanation`，并且 `LeakCheck` 通过构造后赋值的 `self.next_reading`（flow.py:119）指定转移目标，触发 `unknown_step_target`，`NextReading` 被判为不可达。这也是构造后注入依赖的写法。
- objective compile 失败：没有 `pyproject.toml` / `requirements.txt` 声明 `httpx`，只在 README 写了安装命令，导致 `import flow` 失败。
- rubric 漏掉的坏处：RPC 无必要地 `lock_attributes=(RECEIVED.lock(),)`，burst 时并发 publish 会互相 `RpcLockConflictError`，只能靠 controller 退避重试；RPC 没有做任何输入校验；`FlowClosingError` 分支没有退避，可能紧循环最多 200 次。
- rubric 漏掉的好处：`progress()` 同时给出 received/done/leaks/active；Step 设了 retry policy 和 timeout，失败时阻塞后续 reading，保持顺序。
- 能避免失败的 skill 指引：`dex-app-builder/references/fdg-authoring.md` 的 FDG 2.0 Step 指令（`dex:group`、`dex:explanation`）和 `unknown_step_target` 修法（使用已注册的 Step 类型作为目标，例如 `StepMovement.of(NextReading, ...)`）；`dex-app-builder/references/python/python.md` 的项目清单要求（用 `pyproject.toml` 声明依赖）。
- rubric_passed/rubric_total: 8/8
