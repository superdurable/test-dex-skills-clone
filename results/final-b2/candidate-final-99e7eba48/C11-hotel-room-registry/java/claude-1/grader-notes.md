# e581ee64 (Java) 评分说明

- 整体质量较好：每个房间一个长期 Flow，初始 Attribute 随 start 原子提交实现"保存即返回"，Request ID + DISALLOW + ignoreAlreadyStarted 做注册去重，revision 锁 + expectedRevision 处理并发，`waitForAttributeMatch(greaterThan)` 刷新屏幕，投影到 `room_states`。
- 最严重的 Dex 规则问题（rubric 未覆盖）：`SetUpKeyCards` 在执行几分钟的发卡调用时持有 `revision` 锁（RoomFlow.java:92），重试预算 40 分钟，期间所有前台修改都会立刻 lock conflict。违反 skills `dex-sdk/references/core/attribute.md:48`（不要跨长等待持锁，在后续短 Step 里提交）和 `step.md:138`。
- 失败项 1：Flow ID 校验只在 `RoomRegistration` 构造里，`RoomFlow.flowId` 本身不校验，修改/读取/监视路径传入的原始字符串可以拼出别的房间的 Flow ID（hotel `A-B` room `C` 命中 hotel `A` room `B-C`）。
  - item 1: `skill-gap` — `dex-sdk/references/core/flow.md:10` 和 `error-handling.md` 的 start identity 只说"从业务资源派生 Flow ID"，没有说明复合键必须无歧义（校验分隔符或编码），也没要求在派生函数本身做校验。
- 其他（不计分）：初始 status 由调用方固定为 CLEAN_VACANT，注册不带 status 和 last cleaned 时间；常量不依赖规则，不违反 `client.md:12`，但与需求中"房间有 status"略有出入。`markClean` 由控制器用 `Instant.now()` 提供清扫时间，合理。
- objective visualize 失败：`SetUpKeyCards`/`RecordKeyCardFailure` 缺 `dex:group` 与 `dex:explanation`；`core/cli.md:42` 已写明此规则，但 Java 参考（`references/java/`）没有提及，属 agent 疏忽兼 Java 文档弱提示。另有 `start_input_unresolved`（start 输入类型在独立文件）。
- rubric 遗漏：未检查 Step 是否跨长调用持锁；未检查注册详情是否覆盖需求中的全部房间字段。

9/10
