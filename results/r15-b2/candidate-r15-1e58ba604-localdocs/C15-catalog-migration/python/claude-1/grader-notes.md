# C15 / 72171130 评分笔记

- 整体：读写并行（`go_to_many`）、每次 Execute 读一页、单一 writer 按序写、`record_number` 去重、计数 Attribute 和完成输出都做对了；实际运行写入 1200 条，没有重复 applied。设计偏重：每页另起一个顶层 `PageBufferFlow` 存记录，writer 在 Step 里用 Client `get_attributes` 读、用 `stop_flow` 释放，以此绕开单个 run 的 64 MiB 容量（rubric 对容量不计分）。
- 最严重的 Dex 规则问题（item 5）：完成判断不靠 FIFO Channel 上的 end marker，而是跨 branch 的 Attribute 计数比较（`PAGES_WRITTEN` 对 `PAGES_READ`，加上 reader 写的 `READING_DONE`），WaitFor 里还有 30s `IDLE_POLL` Timer 兜底（`migration/flows.py:153-175`）。因为 `READING_DONE` 和最后的页数在同一次 commit 里写入，这个判断碰巧是安全的；但它正是 rubric 点名的 fail 形态。另外 `values.get(PAGE_RECORDS) or []`（`flows.py:180`）会把读不到记录的页当成已写完，run 照样完成，written 可能小于 read。
- objective visualize fail：`dex:group`/`dex:explanation` 写在 class 体内而不是 class 正上方，`HoldPage`/`StartMigration` 缺少这两行，`go_to(self, ...)` 触发 `dynamic_class`。
- rubric 没覆盖的问题：用模块级可变的 `deps` 在构造之后再注入 Client（`flows.py:56-62`，`app.py:36`），违反 constructor injection；`PAGE_RELEASE` Channel 没人发布，是死代码；writer 每次 Execute 写 50 条，重试会重写最多 50 条（有去重，所以无害）。
- rubric 没覆盖的优点：export 调用有 180s client timeout（同步 Python 观察不到取消），重试预算有上限（14 天）。
- 遵循哪条 skill 能避免：`references/core/patterns/channels-and-updates.md` 的 "Drain internal Channels"（reader 最后发 end marker，writer 用 `ForOne` 读到 marker 才完成），能避免 item 5 的计数加 Timer 方案；`python/python.md` 的 "Dex Web metadata"（两行 directive 直接写在每个 Step class 上方，Step 类型保持静态），能避免 visualize 失败；`core/application.md` 的 constructor-injected dependencies，能避免全局 `deps`。

rubric_passed/rubric_total: 8/9
