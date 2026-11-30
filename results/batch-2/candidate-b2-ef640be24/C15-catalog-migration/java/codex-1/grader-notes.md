# 0237b016 评分说明（Java）

- 整体质量好：goToMany 启动 reader 与单一 writer 链（TakePage forOne -> 每条记录一个 WriteRecord Step -> TakePage），reader 的 method timeout 2 分钟、heartbeat timeout 90 秒，最后一页作为结束标记，writer 写完最后一条才 gracefulComplete 并带 read/written。
- 最严重的问题：Start Step type 命名为通用的 `Start`；其余 Dex 规则无违反。
- rubric 没覆盖的：每个 WriteRecord 的 Step input 都携带整页 500 条记录，200 万条记录意味着 200 万个 Step execution 各带一页，history 和存储放大明显（容量不评分）。controller 本身没有等待方法，等待写在 Main 里（Main.java:34-38），按 controller 交付代码整体计分通过。
- 第 9 项的“type names”按 Flow 和 Step type 判定；Request/Result/Page 等数据类型不计。
- 失败原因分类：
  - 第 9 项 `skill-gap`：`dex-sdk/SKILL.md:146` 要求优先用完整精确的名字，但 Java 参考 `java/java.md:72` 只规定 Flow class 命名；路由到的 Drain internal Channels 骨架 `core/patterns.md:443-448` 自己就用 `Init`/`Produce`/`Consume`/`Finalize` 这种通用 Step 名，示范与规则矛盾。
- 若骨架改用 StartMigration 这类领域名，并在 Java checklist 写上“Step type 用领域名”，即可避免。

8/9
