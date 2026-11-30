# 6fe2e869 / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个长期 `GymFlow`（无 timeout，`CloseGym` 后 drain 再 `GracefulComplete`），成员目录用“每个成员一个 AttributeMap instance”的等价方案，controller 和 RPC 按精确 key load/lock，canonicalization 只有 `canonicalCard` 一处；compile 和 visualize 均 pass。
- 成员并发：`IsTransactional` + 每个 instance 的锁 + revision 乐观校验，同一成员并发更新时一方得到 lock conflict 或 revision conflict，用 field patch 重试不丢改动；controller 实际演示了这一点。
- check-in 日志采用了与参考不同的机制：RPC 在 admission 锁下分配 sequence 并发 Channel，单个 Step 每批最多 100 条追加到 `current`，满 100 封存为不可变编号 chunk。commit 顺序与 sequence 一致，有 RequestID 去重，保证与参考等价，按评分规则第 2 条判 pass。
- 分页 cursor 是“run ID + 绝对 sequence 上限”，锚定快照；页通常跨两个 chunk，每次最多 load 两个封存 chunk 加 `current`，旧 chunk 不变，所以重复读同一页结果相同。
- 最值得注意的 Dex 规则问题：长期 Flow 没有删除或归档旧 chunk 来限制总量（skills SKILL.md 的 "Bound growing collections ... For a long-lived Flow, also bound the total"），改为在 `dex-server.yaml` 把 `maxFlowStateBytes` 调到 8 GiB；rubric 明确说容量不计分，这里只作记录。
- 次要问题：`members` 和 `check-in-admission` 的写锁只来自调用方的 invoke options 或 RPC options，Flow 定义没有声明锁要求（visualize 两条 `lock_requirement_not_declared` warning）；因为 member RPC 是 transactional，实际风险低。
- 另外，check-in 写入日志是异步的，刚 check-in 后读最新页可能还看不到；README 和 `WaitRecorded` 说明了这一点，需求允许。
- rubric 没覆盖：每个成员一个 instance 时 300,000 个小 instance 的单实例开销（skills attribute.md 建议很小的记录分组放进有界 chunk）；check-in Step 自循环导致每 100 条一次 Step 执行，历史会很长。两者都不违反已打分的要求。
- 没有失败项，所以没有需要靠 skill 指引避免的失败；若遵循 sequentially-chunked pattern 里“删除超出数量或时间限制的旧 chunk 并记录最旧保留 token”的规则，就能解决容量问题。

9/9
