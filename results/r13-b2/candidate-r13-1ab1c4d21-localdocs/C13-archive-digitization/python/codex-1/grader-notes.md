# 202b90ba / C13-archive-digitization 评分笔记

- 总体：方案正确但明显过度设计。每个 collection 一个 `CollectionDigitization` Flow，另外每个服务一个长期运行的 `ArchiveServiceQueue` Flow（Channel 队列 + `admit_box`/`report_box` 跨 Flow RPC），把 1 分钟 cooldown 做成跨 collection 共享。prompt 没有描述多个 digitization 同时运行，所以每个 box 多出 3 次跨 Flow 调用（enqueue、admit、report），这正是 `references/core/flow.md` 「Find the Flow boundary」里第 4 问说的高频跨 Flow 调用，通常应留在一个 Flow 里。
- 做得好的地方：admission 和 stop RPC 共用 `STATE` lock，停止边界比参考答案更强；reference 由 collection、kind、box 组成且稳定；超时设置为 method/heartbeat 23 分钟、asyncio.timeout 22 分钟、httpx 21 分钟，覆盖 20 分钟的调用并能观察 cancellation；4xx 明确记为 FAILED。
- 最严重的 Dex 规则问题：`ProcessBox` 的失败路由 `on_execute_failure_proceed_to(RetryBox)` 又回到 `ProcessBox`（`service_lane.py:67,106-111`），重试预算等于无界。持续 5xx 或超时时会一直重试，同时卡住该服务的整个队列（所有 collection），已经 stop 的 digitization 也结束不了（stop 只在 report 时生效）。其他 Step 的 `DEX_RETRY` 也设到了 30 天。
- 第 8 项失败：两个 kind 的进度放在同一个 `digitization-state` Attribute，用同一把 lock 写，每个 box 都会互相争用（`RpcLockConflictError` 后靠 Step 重试的 backoff 恢复）。可见性本身满足。
- rubric 没覆盖到的地方：没有 counter 的 RetryBox 循环会让 run 的 history 一直增长；长期运行的队列 Flow 永不结束且没有 Flow timeout；request ID 窗口为 1000，但重放都很近，这里没有问题。
- 能避免这些失败的 skill 指引：`references/core/step.md` 第 150-153 行（重试总时长 + 失败路由转到处理失败的 Step，而不是回到原 Step）；`SKILL.md` 第 333 行（重试直到预算耗尽）；parallel pattern 里「每个固定 kind 用自己的 Step 类型」，让各 kind 写各自的 Attribute；`flow.md` Flow 边界表的第 4 问（高频跨 Flow 调用时通常留在一个 Flow）。
- 服务日志：5 次请求全部 applied，没有重复，也没有同一 business key 带多个 reference。

9/11
