# 80713cc9 / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个长期 `GymFlow`（无 Flow timeout，`leaveChain` RPC 关闭整体），成员目录用“每个规范化卡号一个 AttributeMap instance”（rubric 第 2 项明确接受的替代方案），写入只锁并加载该 instance，锁冲突有限重试后返回 `try-again`。
- 签到日志：RPC 发布到 `check-ins` Channel，由单一 `IngestCheckIns` Step 按批追加到 `checkin-head`（nextSeq + current chunk），满 100 条在同一次 commit 里归档成不可变 `checkin-chunks/<0000000000>`；这正是 skill `patterns.md` 顺序分块 pattern 推荐的高并发写法，比 reference 的“RPC 锁 current”更少冲突。
- 分页用 Client 精确 instance 读取（`getAttributes(logHead, archivedChunks.instance(...))`），token `chunk.lastSeq` 指向已归档 chunk，重复读取稳定；关闭时 `forceCompleteIfChannelsEmpty` 先清空签到 Channel，符合 `channel.md` 的 drain 规则。
- 最严重的 Dex 规则问题：日志没有按 `patterns.md`“长期 Flow 也要限定总量”删除或外移旧 chunk、记录 oldest retained token，gym run 的状态会无限增长（rubric 把容量列为不计分项，所以没有扣分）。
- 次要问题：30 万个很小的成员记录各占一个 instance，`attribute.md` 建议在每个 instance 的开销占主导时把小记录分组成有界 chunk，hash 分区会更省；`IngestCheckIns` 永久循环，每批一次 Step execution，低流量时签到几乎一条一个 history event（README 已说明）。
- `normalizeCard` 会去掉中间的空格（"Abc -12345" 也视为同一个卡号），比 trim 更宽松，业务上可接受。visualize 有 1 个 warning（`start_input_unresolved`：`GymInput` 是从 model.ts import 的），不影响正确性。
- rubric 没覆盖的方面：好的一面是签到走 Channel + 单写入 Step，不同前台签到互不冲突，同一成员的写入真正串行；没覆盖的风险是日志总量不受限，以及 per-member instance 在 30 万规模下的开销。
- 没有失败项；如果遵循 `patterns.md` Sequentially chunked AttributeMap 里“bound the total”和 page-not-found token 的规则，可以补上日志保留上限。
- 9/9
