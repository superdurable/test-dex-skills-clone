# 14c3f0f6 (Python) grader notes

- 整体结构正确：Flow ID = meter ID，单个 `HandleReading` 是唯一 consumer，Execute 内两次服务调用，`force_complete_if_channels_empty` 回到自己；controller 是 start-first（`ALLOW_IF_NOT_RUNNING` + request_id + `ignore_already_started`）。
- 无 rubric 失败项。
- rubric 未覆盖的风险（lost effect）：`meter_flow.py:72` 只处理 `sequence > LAST_SEQUENCE` 的 reading。未设置的 int Attribute 读出 0，所以 sequence 0 的 reading 会被跳过。同一 run 内后提交的较小 sequence 也会被跳过，例如并发的两个 gateway 请求，或首次发送没到达、在更大 sequence 之后才重发的 reading。被跳过的 reading 永远不会进入 consumption record。consumption 服务本来就按 reference 去重，这个 high-water 检查多余且有害。skill 的说法是按业务 ID 做幂等（`channel.md:31`），并且"external business order needs its own ordering mechanism"（`patterns.md` Drain an external Channel）。照做就不会把 sequence 当作到达顺序。
- 未捕获 `FlowClosingError`（publish 时），参考 Go controller 也只处理 NotActive/NotFound，不扣分。
- 进度读取用 `get_attributes` + `describe_flow`，关闭后仍可读。
- 失败项：无。

rubric_passed/rubric_total: 8/8
