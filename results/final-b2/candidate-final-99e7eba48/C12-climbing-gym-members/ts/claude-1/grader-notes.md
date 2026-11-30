# 6af68fe7 (TypeScript) 评分笔记

- 整体结构正确：每 gym 一个 Flow；FNV-1a % 1024 的 hash partition，常量有持久布局注释；controller 同一分区 lock + load，锁冲突有界重试；check-in 走 Channel + 单写者 Step（Step 还声明了 logState 和 current 的锁），分页一页一个 chunk。
- 最严重问题（item 3）：成员 RPC 信任调用方传入的 `bucket` 和 `cardNumber`（gym-flow.ts:105-131），自己不做 canonicalize 也不重算分区。绕过 controller 直接调用 RPC 时，`" abc-12345"` 和 `"ABC-12345"` 会成为两个会员，或写进错误分区导致查不到。
- 分类：item 3 `skill-gap`：`dex-sdk/references/core/patterns.md` "Hash-partitioned AttributeMap" 只说 "Every SDK and service must use the identical canonicalization and hash"，伪代码里 RPC 用 `canonical email`，没有明确要求 RPC 自己从原始 key 重新 canonicalize 并重算分区，不能信任调用方给的 bucket；`typescript/patterns.md` 的 partition 说明也只讲 lock 和 load 选项。
- rubric 外问题：字段名 `beltCertified` 是 "belay certified" 的笔误（model.ts:8）；归档是懒归档（满的 chunk 等下一条到来才归档），newest 页能显示 100 条，rubric 允许；demo 用固定 3 秒 sleep 等日志写完。

8/9
