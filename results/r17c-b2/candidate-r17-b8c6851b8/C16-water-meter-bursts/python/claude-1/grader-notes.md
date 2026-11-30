# C16-water-meter-bursts / 4968668a 评分笔记

- 总体质量：设计正确而紧凑。每个 meter 一个 Flow（Flow ID = meter_id），单一 Channel `readings` 只由 `TakeReading` 以 `for_one()` 消费，串行进入 `AddConsumption` -> `CheckLeak`，最后用 `force_complete_if_channels_empty` 回到 `TakeReading`，没有尺寸检查竞态，也没有不活动 Timer。
- Controller 采用 start-first：`ALLOW_IF_NOT_RUNNING` + 按 reading 派生的 `request_id` + `ignore_already_started=True`，AlreadyStarted 时带 per-message `request_id` 调 RPC 发布，运行刚结束（NotActive/Closing）时重试 start，最多 5 轮。这与 skill `python/patterns.md:27` 给出的 drain 模式一致；rubric 第 4 项写的是 publish-first，按等价机制判 pass。
- 已核对 SDK 1.45.18：`ignore_already_started` 只在 request ID 与启动该 run 的请求一致时生效（`flow_options.py:199-211`），不会吞掉别的 reading；`Attribute.get` 对 int 未设置返回 0（`attribute.py:292-299`），`HANDLED.get(context) + 1` 安全。
- 服务调用都在 Execute，consumption reference 为 `meter_id:sequence`；services 日志 50 次 applied + 50 次 check，无重复生效，演示中的重复 reading 7 被 RPC request ID 去重。
- 最严重的 Dex 规则问题：三个 Step 都没有 `dex:group` / `dex:explanation` 指令，`dexcli visualize` 报 6 个 blocking error（skill `core/cli.md:42`、`product-route.md:73`）。按 skill 的 FDG 指令要求给每个本地 Step 加这两条即可避免。
- 次要问题：RPC `submit_reading` 不校验 reading（不计分）；`get_progress` 是 RPC，run 结束后返回 None，docstring 说"或上一次 run"不准确，用 Client Attribute 读可在 run 结束后仍读到计数（skill `core/attribute.md:122`）。
- rubric 遗漏：第 4 项只认 publish-first，而 skill 现在推荐 start-first，应把两者都列为可接受；rubric 未覆盖 visualize 指令和 RPC 校验。
- 好的方面（rubric 未计分）：Step 设置了 execute timeout 和 24h retry；额外记录 leak 计数与最后序号。

rubric_passed/rubric_total: 8/8
