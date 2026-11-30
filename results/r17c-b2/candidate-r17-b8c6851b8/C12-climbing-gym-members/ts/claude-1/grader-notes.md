# 26900731 / C12-climbing-gym-members 评分备注

- 总体质量：成员目录部分很扎实：用 FNV-1a 把卡号哈希到 256 个固定分区，canonicalCard 只有一份；调用时只锁、只加载目标分区；部分字段的 patch 在锁内合并；锁冲突有退避重试，最后抛 TryAgainError。签到日志每段用 current 加 archived 计数做顺序分块，旧页稳定。
- 最严重的 Dex 规则问题（第 1 项）：为了避开 64 MiB 限制，把日志拆成多个 CheckInLogFlow 段 Flow，但这些段由调用方（controller 的 joinGym、checkIn）一步一步启动，leaveGym 也是先停 GymFlow、再逐段 stopFlow，没有一个 gym Flow 拥有并整体关闭这些段。leaveGym 中途崩溃会留下开着的段，README.md:17 也承认存在遗留段。rubric 明确判这种方案不通过。
- 客观检查：compile 通过；visualize 为 error，但 job.json 没有记录原因（visualizeFiles 和 notes 都是空的）。我只在副本上做了诊断性复现，不影响评分：工作区自带的 typescript 7.0.2 让 analyzer 报 `Cannot read properties of undefined (reading 'Latest')`；换成 typescript 5.9.3 后，GymFlow 和 CheckInLogFlow 都 valid、没有 diagnostics。score.json 里保留 harness 的原值 error。另外核对过：lockWaitMs 10_000 小于 RPC 默认 60 秒的 handler timeout，所以是合法的。
- rubric 没覆盖的优点：check-in 的 requestId 在重试和换段时保持不变；advanceLogSegment 用 Math.max 加锁，保证段号单调递增；查询和翻页用 client.getAttributes 只读单个实例，与只加载一个实例的 RPC 有同样的保证。
- rubric 没覆盖的问题：joinGym 每次调用都用随机 requestId，所以 requestId 起不到去重作用，只能靠捕获 FlowAlreadyStartedError；而且 GymFlow 和第 0 段分两次启动，不是原子操作。关闭用的是 TERMINATE，不是优雅完成。重新加入时会复用旧的段 Flow ID，没有说明这时的语义（不计分）。
- 怎样能避免第 1 项失败：SKILL.md 的 limits 表格建议，增长的集合放进单个 Flow 内的顺序分块 AttributeMap，旧块删除或归档到外部存储，Flow 只保留引用。SubFlows 一节也写明父 Flow 关闭时 Dex 不会停止子 Flow。按这两条指导，应该保持一个 gym Flow（容量问题交给部署时调高限制），或者由 gym Flow 自己启动并关闭各段，而不是让调用方逐个处理。
- 8/9
