# 7b143f65 / C12-climbing-gym-members 评分笔记

- 整体质量高：一个 gym 一个长期 Flow（`Gym`，Flow ID `gym-<b64>`），用 Step 等 `graceful_completion_requested` 并由 `stop_flow(GRACEFUL_COMPLETE)` 整体关闭；会员目录用"每个会员一个 AttributeMap instance"（rubric item 2 认可的等价方案），controller 按确切 instance 加载和加锁；签到日志是 `log-size` + `current` chunk、满 100 条在同一 RPC 里归档；分页 token 锚定 `run_id:end`，读固定序号区间，可重复且稳定。
- agent 还在真实 `dexcli dev` 上跑了端到端验证（`.local/verify.py`：并发 24 张卡、同卡竞争出现 lock conflict 且两次修改都保留、205 次签到分页稳定、关闭后拒绝访问）。
- 最严重的 Dex 规则问题（不影响得分）：`register_member` / `update_member` 是 read-modify-write，但锁完全依赖调用方在 invoke 时传入，RPC 自身没有任何防护；visualize 报 `lock_requirement_not_declared`（gym_flow.py:120）。不经 `GymController` 的调用方会无锁写。参考答案同样把锁放在调用方，且 SDK 1.45.17 没有 `writes_require_lock`，所以只记为风险。
- 次要问题：`get_member` 和 `get_log_position` 标了 `is_transactional=True`，只读查询因此在关闭后不能读已保留的 run（rpc.md 的 Snapshot 模式更合适）；check-in 时间由 Worker 的 `datetime.now` 给出，而不是前台输入（RPC 里可以接受）；函数名 `normalize_card` 违反仓库的命名规则（不在 skill 评分范围内）。
- 签到 RPC 只加 `LOG_SIZE` 单例锁就写 `LOG_CHUNKS`，符合 attribute.md 的"单例协调锁"模式，所有写入方共用这把锁，没有竞争。
- rubric 没覆盖的优点：check-in 支持稳定 request ID 去重并在 lock conflict 时有界退避重试；重复注册被拒绝；签到前校验卡已注册；`dex-dev.yaml` 把 `maxFlowStateBytes` 调到 4 GiB 并在 README 说明容量（rubric 不计分）。
- rubric 没覆盖的缺点：分页每次可能加载 2 个归档 chunk 加 `current`，比"一页一个 chunk"多一次加载，但有上限，仍符合 item 7。
- 本次没有失败项，不需要指出能避免失败的 skill 指引；要消掉 visualize warning，可按 attribute.md / rpc.md 的"dynamic read-modify-write 同时选 lock 和 load"在 RPC 内校验，或等 SDK 支持声明锁要求。

9/9
