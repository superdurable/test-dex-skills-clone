# 674c634f / C16-water-meter-bursts 评分说明

- 整体质量高：每个 meter 一个 Flow（`water-meter-<sha256(meterId)>`），start input 由 `RecordConsumption` 处理，后续 reading 经 `enqueueReading` RPC 进入 `readings` Channel，由唯一消费者 `TakeReading`（`forOne`）按序取出；两个服务调用分别在 `RecordConsumption` / `CheckForLeak` 的 Execute 中，consumption reference 为 `meter_id:sequence`；收尾用 `forceCompleteIfChannelsEmpty([readings], goTo(TakeReading))`，原子判断。
- Controller 采用 describe-first：running 时带 runId 调 RPC，completed 时用 `ALLOW_IF_NOT_RUNNING` + `requestId start:<seq>` + `ignoreAlreadyStarted` 启动，AlreadyStarted/NotActive/Closing 都重试。对 completed 的 run 与 RPC-first 等价。
- 最严重的问题（item 4 失败）：controller.ts:89-92 当最新 run 为非 completed 的终态（StopFlow 取消、失败、超时）时直接抛错且不重试，返回 503，此后该 meter 的所有 reading 都被拒绝，违背"每条 reading 都必须被接受"；`ALLOW_IF_NOT_RUNNING` 本可直接开新 run。RPC-first 设计在此路径会收到 not-running 并启动新 run，所以 describe-first 在这里不等价。
- 额外做得好：RPC 用 `admitted-sequences` AttributeMap 去重，并在已完成 run 中查该 sequence，使"已 publish 进已完成 run 的 reading 重发"也报告 accepted，比参考更强；Execute 失败用 `ExecuteFailure.proceedTo(Retry*)` 保持队首不丢。
- 轻微点：RPC 不只是"校验 + publish"，还写去重 AttributeMap 并加 `admission-lock`；这些不被任何 Step 读取或加锁，不触发 item 7 的失败条件。
- Rubric 未覆盖：admit 循环无上限重试，HTTP 请求可能长时间挂起；describe 与 invoke/start 之间是 check-then-act 窗口，靠重试收敛，多一次读。
- Objective：job.json 中 visualize 为 `error`（`visualizeFiles` 为空，workspace 无 `node_modules`，`.local/clean-install` 下另有一份 Flow 文件），视为缺失结果；我在 scratchpad 副本中 `npm ci` 后运行 `dexcli visualize src/meter-flow.ts`，valid 且无 diagnostics，记为 pass。compile 取 job.json 的 pass。
- 若遵循 skill `dex-app-builder/references/core/patterns/channels-and-updates.md` 的 "Drain an external Channel" 控制器骨架（start-first，missing-or-inactive 时再 start，有限次重试后返回 unconfirmed），可同时避免终态卡死和无界重试。

7/8
