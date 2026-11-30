# 71dc86be / C14-ambulance-dispatch 评分说明

- 整体质量：高。业务行为全部正确，三家 geocoding provider 和五个 station 都是独立的 Step execution，取消通过 `services.cancellable` 关闭 HTTP 连接（log 中 loser 都是 `aborted_by_client`）；dispatch 用 `<flowId>:<station>:<crew>` 作为稳定 reference，`timeout_after_apply` 后重试被去重；heartbeat 和 method timeout 都覆盖 3 分钟和 5 分钟的调用。
- 设计取舍：没用 Join 和 sibling cancel，而是 Channel + 等待 Step（`AwaitLocation`、`AwaitCrews`）在同一个 decision 里写 Attribute 并用 `with_canceling_steps` 取消其余 Step。这是正确的 Dex 设计，保证相同（单一写入者、按 commit 顺序取前 1/前 2、durable cancel），item 1/3/5 按等价机制判通过；但比 winner 自己取消多一次 Step 调度，loser 的计费会多持续一次 WaitFor+Execute 的时间。
- 最严重的 Dex 规则问题：`dexcli visualize` 失败（5 个 error）。`get_steps` 用列表展开注册 Step（`dynamic_step_target`，flow.py:429），`go_to_many` 的目标来自实例列表（`unknown_step_target`，flow.py:118-119），而且没有任何 `dex:group` / `dex:explanation`。rubric 不计这一项。
- 其他 rubric 未覆盖的问题：用 `provider` 后缀和 `slot` 编号生成 Step type（`Locate_atlas_geo`、`RequestCrew0..4`），而不是一个 Step type 跑多次；Step 之间靠构造后赋值（`self.await_location.locates = ...`）互相引用；多个并发 Step 都写 `status` Attribute；all-fail 路径用 `force_fail`，dispatch 失败也直接 `force_fail`（不计分）。
- 优点（rubric 未覆盖）：controller 的 `request_id` 和 `ignore_already_started` 让重复报案只启动一次；`AwaitCrews` 在剩下能回答的 station 不足 2 个时会主动结束，不会无限等待。
- 能避免上述问题的 skill 指引：dex-app-builder SKILL.md 第 496 行（"use targets the analyzer can resolve ... fix every `dexcli visualize` error diagnostic before handoff"）和 references/core/cli.md 第 42 行（每个本地 Step 带一个 `dex:group` 和一个 `dex:explanation`）；照 patterns 的 first-win / partial join 写法（一个 Step type + 静态目标）也能同时消除 dynamic target 错误。
- station 列表来自提供的 `/stations/nearest`，不是写死的列表。

rubric_passed/rubric_total: 10/10
