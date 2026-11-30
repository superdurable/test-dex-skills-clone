# be0d6739 / C13-archive-digitization 评分笔记

- 整体质量高：`StartDigitization` 用 `go_to_many` 同时启动两个 `AdmitBox`（同一 Step type，以 `Service` 区分 kind），每个 box 走 `AdmitBox`（WaitFor 1 分钟 Timer + 锁内检查 stop）→ `ProcessBox`（一次 Execute 处理一个 box），两条分支都以 `graceful_complete` 结束。
- 停止边界比参考答案更强：`AdmitBox` 的 Execute 与 stop RPC 共用 `stop-requested` 锁，RPC 同时向两个 Channel 发消息唤醒正在 cooldown 的分支（`Wait.any_of(Timer, Channel)`）。
- 调用真实提供的服务，reference 为 `<flow_id>/<kind>/<box>`；`ProcessBox` 设 25 分钟 method/heartbeat timeout、最多 8 次重试、4 小时总时长，失败路由到 `RecordBoxFailure` 并结束该分支，不会重入。
- 代理自己跑了带 server/worker 重启和 stop 的端到端验证；services 日志无重复应用、无多 reference。
- 最严重的 Dex 规则问题：无。
- rubric 未覆盖（偏好层面）：`dexcli visualize` 给出 3 个 `unused_resource` warning，因为 progress Attribute 通过 `progress_for()` 间接访问；直接引用会让 Flow Definition Graph 更清楚。
- rubric 未覆盖：同一 box 的重试间隔从 2 秒起，没有遵守 1 分钟 pause；但重试是同一 box、同一 reference，服务会去重，影响很小。
- rubric 未覆盖：4xx（非 408）直接把该分支记为 `failed` 并结束，属于合理的业务判断；README 清楚说明了假设（box 从 1 编号、每个客户同时只跑一个 collection）。
- Flow type 名为 `Digitization`，偏通用但唯一，未计分。

11/11
