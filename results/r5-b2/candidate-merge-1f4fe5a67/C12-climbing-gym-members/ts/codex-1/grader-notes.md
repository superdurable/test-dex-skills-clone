# 811ba2d9 (TypeScript) 评分说明

- 整体正确但写得很紧凑：一个 Flow 对应一个 gym；FNV-1a % 4096 分区加字典 bucket；分区锁加 revision 乐观并发；check-in 和 close 走同一个 FIFO Channel，不丢已接受的 check-in；分页 token 是序号快照，跨块也稳定。
- 失败项：分区数 4096 直接内联在 `partition()` 里，没有具名常量，代码里也没注明它是持久布局（只有 README 说 hash 固定）。
- 其他问题（rubric 未覆盖）：锁冲突直接抛给调用方，没有重试（rubric 允许）；Step 每次只处理一条命令；保留 10M 条后删除最旧块；README 给出了 4 GiB 的服务器配置（容量项，不计分）。
- 失败原因分类：
  - item 5: `skill-gap` — `dex-app-builder/references/core/patterns.md` 第 725-727 行和 `self-check.md` 第 10 行说明分区数和 hash 是持久布局，但 Hash-partitioned AttributeMap 一节的骨架用的是未定义的 `partitionCount`，也没要求把它定义为具名常量并在代码里注明不能改。agent 用了 `v1-` 版本前缀，但分区数仍是没有注释的魔数。

rubric_passed/rubric_total: 8/9
