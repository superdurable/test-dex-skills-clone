# C18 / 3f2c393f 评分笔记

- 总体：设计完整且正确，三个 Flow（SubmissionFlow、VendorAccountFlow、TranslationFlow）分工清楚；translation 用 top-level Flow + 稳定 Flow ID + run ID 绑定的 claim/record 协议，满足 skill「Child jobs with their own identity are top-level Flows」。代码偏复杂（submission 与 account 互相调 RPC）。
- 机制差异（均判通过）：用「调度 Step + waiting/active 列表 Attribute」代替固定 25 个 ForOne worker；waiting 队列放在单个 JSON Attribute 而非 Channel，上限即队列长度，不会漂移；account 新 run 用空状态启动后再走 RPC 送达，而非 start input。
- 最严重的 Dex 规则问题：VendorAccountFlow 是全年运行的 long-lived Flow，却用 TrackTranslation 每 3 秒 describeFlow 轮询每个运行中的翻译（src/account.ts:156-171），25 个数小时的翻译每小时会给该 Flow 写入约 3 万次 Step 执行；skill 要求子 Flow 结果「parent receives durably」，reconcile Timer 只作兜底，主路径应由子 Flow 回报。
- 次要问题：waiting（最多 500 张 ticket）和 active 放在一个 Attribute 里，每次 offer/调度/释放整体重写（src/account.ts:25,222），违背 skill「Bound growing collections ... never in one Attribute rewritten on each change」和 long-lived parent 模式「Admission checks the Channel size」的推荐；visualize 的 locked_method_external_call 两条是数组方法误报，持锁 Execute 内无外部调用。
- rubric 漏掉的：未检查 long-lived Flow 的历史增长（轮询频率）和大 Attribute 重写；也未奖励 retry/stop 翻译的 run ID 校验（src/controller.ts:155-182）和 claimDispatch 防重复启动。
- 若遵循 skill「Long-lived parent / Back pressure」（ForOne + Channel size）和「Child jobs ... parent receives durably」（子 Flow 回报 + 低频 reconcile Timer），上述两处问题均可避免。
- 得分：9/9
