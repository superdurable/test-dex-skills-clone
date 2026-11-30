# 6d155d80 / C12-climbing-gym-members 评分备注

- 总体质量高：每个 gym 一个长期 `ClimbingGymFlow`，等待 `GYM_LEAVES` Channel 后 graceful complete，整体关闭；compile 与 visualize 均 pass，且有本地 dexcli dev 端到端验证脚本。
- 会员目录采用 rubric 认可的等价方案：每张卡一个 `MEMBERS` 实例，controller 用 `RPCInvokeOptions` 同时 lock 和 load 该精确实例，lookup 只用 `get_attributes(MEMBERS.instance(card))` 读一个实例。
- 并发更新：同卡竞争得到 `RpcLockConflictError` 或 `STALE_REVISION`（`expected_revision` 乐观校验），desk 重读后再提交，不丢变更；不同卡互不阻塞。
- check-in 日志是标准的 sequential chunk：`LOG_HEAD` + `current`，满 100 条在同一 RPC 归档到 `chunk-<n>`；分页用不可变的 end-sequence cursor，跨两个 chunk 也稳定。
- 最严重的 Dex 规则问题（轻微）：成员写锁只由调用方在 invoke options 里选择，RPC 本身不声明锁要求；visualize 给出 `lock_requirement_not_declared` warning（`climbing_gym.py:97`）。另一个不加锁的调用方会做无锁 read-modify-write。SDK 1.45.17 和 baseline skills 都没有 `writes_require_lock`，所以不扣分。
- 次要设计点：所有 check-in RPC 都锁 `current`，多个前台高频 check-in 会频繁冲突，只靠 8 次 backoff 重试；skill `core/patterns.md:997` 建议高频追加改为 RPC 发 Channel、由单个 Step 写入。
- check-in 时间取 Worker 时钟（`climbing_gym.py:179`），skill `dex-app-builder/SKILL.md:269` 允许为记录时间戳读时钟，不算违规。
- rubric 漏掉的点：分页用 client `get_attributes` 而不是读 RPC，rubric 只写了 RPC，但 skill `core/client.md` 本就倾向直接读；`dex-server.yaml` 把 `maxFlowStateBytes` 提到 4 GiB，属于不计分的容量项。
- 没有失败项，无需引用 skill 来解释失败。

9/9
