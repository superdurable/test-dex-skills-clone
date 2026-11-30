# 7e2511da / C16-water-meter-bursts 评分说明

- 总体质量高：每个 meter 一个 Flow（Flow ID = meter ID），单一消费者 `AddConsumption` 用 `for_one()` 读 `readings` Channel，`CheckLeak` 以 `force_complete_if_channels_empty` 加 fallback 回到消费 Step 收尾，静默 meter 不留运行中的 run。
- Controller 采用 start-first（`ALLOW_IF_NOT_RUNNING` + 每条 reading 的 `request_id` + `ignore_already_started=True`，`FlowAlreadyStartedError` 时 publish，`FlowNotActiveOrNotFoundError` 时回到 start，最多 3 轮）。rubric 写的是 publish-first，但这正是 skill `references/python/patterns.md` 里 External publishing drain 的写法，保证相同，所以 item 4 判通过。
- 已核对 dex-python-sdk 1.45.17：未设置的 `int` Attribute 读出 0，所以 `DONE_COUNT.get(context) + 1` 正确；`get_attributes`、`invoke_rpc(options=RPCInvokeOptions(...))` 签名正确。
- 最严重的 Dex 规则问题：无。小瑕疵：`AddConsumption` 声明为 `Step[Reading]`，fallback 却传 `None` 作输入，类型上不严谨（参考答案用 `PendingMeterReading` 包装类型）；RPC 不做输入校验；`LAST_SEQUENCE` 写了但没人读。
- 两次 service 调用拆成两个 Step（rubric 允许），done-count 按 run 计数、新 run 归零，README 已说明。
- 失败返回 `False` 而不是抛错，调用方需要检查返回值；这算报告了失败，不算吞掉 not-running 错误。
- rubric 漏掉的点：没有检查 Step 输入类型是否和 fallback 输入一致，也没有要求 RPC 校验输入（参考答案做了，但不计分）。
- 遵循的 skill 指引：dex-app-builder 的 Start first / Request ID + ignore-already-started 规则，以及 Python patterns 的 External publishing drain 一行。没有失败项。

8/8
