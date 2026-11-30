# 15cd3c65 C14-ambulance-dispatch 评分说明

- 整体质量：代码工整，真实调用了提供的服务，取消、超时预算、dispatch reference 和 Client 读取都处理得认真；compile 和 visualize 都通过。主要问题是两处并行都做成了单个 Step 内的进程内竞速。
- 最严重的 Dex 规则问题：`LocateAddress`（src/flow.rs:151）和 `RequestCrews`（src/flow.rs:221）都在一个 Execute 里用 `FuturesUnordered` 竞速三个 provider 或五个 station。没有 `GoToMany` 加 sibling cancel，也没有 Join 的 `forBranches(round, 2)` 加取消，所以 item 1 和 item 4 失败。
- 进程内竞速的代价：Worker 在 5 分钟的 crew 竞速中崩溃时，已经收到的答案会丢失，重试时会再次请求全部五个 station（README 自己承认了这一点）。Durable branch 会按 station 分别提交结果。
- 按 rubric 的单独计分规则，item 2、3、5 按进程内版本给了通过：每个 provider 有 3 次有界重试，失败的 provider 被跳过；选中前两个答案时会立刻 drop 其余连接（services-log 里 rostering `aborted_by_client` 共 15 条）；同一个决策派出这两个 crew。
- rubric 没覆盖到的好处：Flow ID 取 incident number 的哈希，request_id 包含 address，所以同一 incident number 换了地址会被拒绝；dispatch 重试耗尽后转到 `RecordUnconfirmedDispatch`，并保留 reference 便于对账；每个 crew 的 dispatch 是一个独立 Step。
- rubric 没覆盖到的不足：所有 provider 都失败时，或可用的 crew 不足两个时，run 会直接 force_fail（rubric 不计分）；`LocateAddress` 的 heartbeat 是 560s 静默等待，没有在调用中发 heartbeat。
- 超时：HTTP 调用都设了 client timeout（180s/300s/10s），并在异步 select 里轮询 `is_cancelled`，Rust 下能观察到取消。
- 站点来源：使用 `GET /stations/nearest`，没有硬编码。
- 可避免失败的 skill 指引：`patterns.md` 的 first-win（`GoToMany` 加 `cancel_sibling_steps`，每个 provider 一个 Step execution，`ExecuteFailure` 转到 `DeadEnd` 分支）和 "Partial join and reset"（Join fork 五个 branch，`forBranches(round, 2)` 后取消 sibling）。skill 明确要求把每个外部调用放进独立的 Step，不要在一个 Execute 里做进程内竞速。
- 8/10
