# 86515fad (TypeScript) 评分说明

- 整体质量高：一个 Flow 对应一个 gym；FNV-1a % 4096，带版本前缀 `v1-`，并注明 "Never change without a new version"；分区锁加有限重试加 `TryAgainError`；字段级更新；check-in 经 Channel 由单写 Step 批量追加（每次最多 50 条）；分页只读一个块。
- 没有明显的 Dex 规则违反。
- rubric 未覆盖的问题：`waitFor` 里 departure 优先，leave 时已确认但还没追加的 check-in 会被丢弃；check-in 要先查成员（可接受的替代）；日志只保留最新 2M 条，旧块直接删除，没有归档（容量项，不计分）；`main.ts` 用固定 sleep 等日志落地；默认地址是 7233，不是 dexcli 的 8801。
- visualize 有一个 warning（`start_input_unresolved`：start input 类型定义在另一个文件里），不影响评分。

rubric_passed/rubric_total: 9/9
