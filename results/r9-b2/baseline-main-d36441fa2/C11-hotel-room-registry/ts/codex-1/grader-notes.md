# C11 d0210b0b 评分说明

- 总体质量高：每个房间一个长期 Flow，Flow ID 用 hotel code 和 room number 的 JSON 数组做 sha256，编码无歧义。PMS 调用放在不加锁的 `RequestRegistrationNumber` Step，参考号来自 Flow ID；随后由加锁的短 Step `SaveRoomRegistration` 在同一 commit 写入记录、登记号和 revision=1。controller 用 `waitForStepCompletion` 等待这个 Step 完成后再返回。
- key-card Step 设置了 420s 的 heartbeat timeout 和 method timeout，覆盖 3 分钟的 stub，并传入 `cancellationSignal`；结果由加锁的短 Step 写回，revision +1，最后 `deadEnd` 保持 Flow 开着。
- 并发：`UpdateRoom` RPC 锁住 `room_state`，并检查 expectedRevision；锁冲突和 revision 不符都返回 "try again"。刷新：用 int64 `room_revision` 加 `waitForAttributeMatch(greaterThan)`。
- 没有发现违反 Dex 规则的问题。
- rubric 没覆盖的设计选择：所有字段放在一个 JSON Attribute `room_state` 里投影到 jsonb 列，SQL 侧用 generated columns 拆成字段。这和 rubric 写的"逐个 Attribute 投影"不同，但能满足分析师按列查询的需求，所以判通过。代价是每次修改都重写整条记录，key-card 写回也必须对整条记录做加锁的 read-modify-write（方案里已经加了锁）。
- Flow ID 是哈希值，在 Dex Web 里不好辨认；没有 rowKey，表主键是 `flow_id`，另外在 (hotel_code, room_number) 上建了唯一索引。rubric 不计分，只记录在这里。
- `SaveRoomRegistration` 写入前没有再检查记录是否已经存在。目前流程上只会进入一次，所以没有问题。
- 代码自带本地验收脚本（`.local/acceptance.mjs`），用真实 PostgreSQL 验证了冲突、重试、watch 和 SQL 投影，这是加分项。
- TypeScript 把取消信号传给了 stub，所以不需要另外加 client timeout。
- 没有失败项，因此不需要指出哪条 skill 规则本可以避免失败。

rubric: 10/10
