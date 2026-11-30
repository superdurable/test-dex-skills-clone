# 584bc66a / C12-climbing-gym-members 评分说明

- 整体质量高：每个 gym 一个长期 `GymFlow`（Flow ID 来自 gymId，无 Flow timeout），成员目录用 FNV-1a 对 `MEMBER_PARTITION_COUNT=4096` 取模的 hash 分区 AttributeMap，控制器只 lock+load 目标分区；签到日志是 `current` + 定宽编号归档 chunk 的顺序分块 AttributeMap，翻页每页只读一个 chunk。compile 与 visualize 都通过。
- 签到没有用"RPC 锁 current chunk 后追加"的参考做法，而是 RPC 把签到发布到 `check-ins` Channel，由单一 `DrainCheckIns` Step 批量追加并归档，关闭时用 `forceCompleteIfChannelsEmpty` 先把队列排空。这是 skill 里的 Drain an external Channel 模式，持久、无竞态，签到之间也不会互相锁冲突，判为等价通过。
- 最严重的问题（不算硬性违规）：超过 `MAX_RETAINED_CHUNKS`（1000 万条签到）后会按 key 删除最旧的 chunk，删除前没有在 Flow 外归档；业务要求"每次签到都进日志"，也没提保留期。skill（patterns.md "Sequentially chunked AttributeMap"）要求业务必须保留时先在 Flow 外归档再删除。
- 次要问题：签到是异步写入的，刚签到后立刻翻页可能还看不到，`main.ts:28` 用固定 `sleep 1500ms` 等它落盘；签到洪峰下 Channel 的排队数量上限没有处理；`registerMember` 在 lock 冲突后重试时不带 requestId，如果第一次调用其实已经提交，重试会返回 ALREADY_EXISTS。
- rubric 没覆盖的优点：卡号先校验格式再规范化，成员记录带 version，翻页 token 格式错误或已被清理时显式报错，`openGym` 用 requestId 和 ignoreAlreadyStarted 做幂等，控制器统一放在 `GymDirectory` 这个应用边界里。
- rubric 没覆盖的问题：上面说的签到写入延迟和保留期删除，rubric 都没有评分。
- 没有失败项，所以不需要指出"按哪条 skill 做就能避免"。如果按 skill 的保留规则在删除前先在 Flow 外归档，就能消除保留期的问题。

9/9
