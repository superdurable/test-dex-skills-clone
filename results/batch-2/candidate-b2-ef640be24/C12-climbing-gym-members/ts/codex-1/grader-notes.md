# e73d5055 (TypeScript) 评分笔记

- 整体正确但较简略：每个 gym 一个 GymFlow；成员目录 SHA-256 截断 % 1024 hash 分区 + 字典，写入锁加载同一分区；签到和关闭共用一个 command Channel，单一 consumer Step 每次处理一条，chunk 100；关闭用 `forceCompleteIfChannelsEmpty`，不丢已接受签到。
- 分页用 count 快照作 token，读至多两个 chunk 加 current，页面稳定。
- 第 5 项失败：`bucketCount = 1024`（src/gym.ts:10）旁没有任何说明它是固定持久布局的注释，只有 README 写了；rubric 要求在代码中说明。属轻微问题，但按 rubric 字面判失败。
- rubric 未覆盖：`jsonCodec` 都没有 `typeName`（skills `typescript.md:106` 建议提供）；lock conflict 不重试，直接抛给调用方；controller 默认地址 `localhost:8080`；代码高度压缩（一行多语句），可读性差；consumer `forOne` 每条签到一次 Step 执行。
- 如果 skills 在 hash 分区模式里要求"在分区数常量旁注明它是持久布局"，即可避免第 5 项失败。

失败原因分类：
- 第 5 项：`skill-gap`。`dex-sdk/references/core/patterns.md:659` 和 `self-check.md:10` 只说分区数和 hash 是持久布局、要在首次发布前定下，没有要求在代码中的常量处写明；agent 已在 README 说明，说明它知道规则，只是放错了位置。

8/9
