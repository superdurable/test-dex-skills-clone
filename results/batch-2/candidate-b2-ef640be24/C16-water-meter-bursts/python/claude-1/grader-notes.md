# 662a4477 (Python) 评分笔记

- 整体正确：start 读数直接进入 `ProcessReading`，之后由 `AwaitReading` 唯一消费 `READINGS`。处理完用 `force_complete_if_channels_empty` 原子关闭，fallback 回到 `AwaitReading`。
- Controller 与参考设计一致：先 RPC，not-running 时以 `ALLOW_IF_NOT_RUNNING` + request_id + `ignore_already_started` 启动，AlreadyStarted 后再 RPC，closing 时退避。
- 额外加了需求没提的运维流程：Execute 重试 5 次后进入 `AwaitOperator`，等操作员 retry 或 skip，期间这个 meter 的 run 一直开着，skip 还会跳过一条读数。这是超出需求的设计，rubric 不计分，但违背了「每条读数都必须处理」的业务意图，也让这个 meter 的读数被无限期阻塞。
- `DONE.get(context) + 1` 在未设置时得到 0（SDK 1.45.17 `_invocation_context._default_value`），没有问题。
- 失败项：无。
- 8/8
