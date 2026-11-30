# cff9f929 (Python) 评分笔记

- 整体质量好：每 gym 一个 Flow；会员 instance 名是 canonical card 的 SHA-256（等价于按 card 精确命名的 per-member instance），controller 精确 lock + load；revision 乐观并发叠加 instance 锁，不丢修改。
- check-in 走 Channel + 单写者 Step（每次一条），满 100 条在同一提交里归档；分页 token 是 count 快照，一次 `get_attributes` 读 COUNT + current + 至多两个 chunk，页稳定。
- 没有严重 Dex 规则违反。
- rubric 外问题：`get_log_page` RPC（gym.py:164-181）只静态 load 了 `current`，读归档页会因为 instance 未加载而失败；controller 没用它，属死代码隐患。`CloseGym` 与写者 Step 并行运行，写者正在执行（消息已出队）时 `force_complete_if_channels_empty` 可能直接完成 Flow，最后一条 check-in 可能没写进日志（推断，未验证）。controller demo 没演示多个前台并发。
- 未通过项：无。

9/9
