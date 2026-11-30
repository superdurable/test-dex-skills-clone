# C14 ambulance dispatch 评分说明 (b216fc3d)

- 整体质量高：`dispatch_flow.py` 用三个 Join 分别实现地理编码竞速、5 选 2 的 cancelling partial join 和两路派车汇合，compile 和 visualize 都通过，诊断为 0。
- 地理编码没有用"赢家 Step 自己 cancel siblings"的写法，用的是 `GEO` Join 的 `for_branches(round,1)`，由 `ChooseLocation` 在同一个 decision 里写 `LOCATION` 并 `with_canceling_steps(GeocodeAddress, GeocodeFailed)`。skill 明确允许"a Join for the first k of n"，失败分支用 `GeocodeFailed` 报 `None`、join 循环等下一个结果，失败处理正确，所以第 1、3 项按等价机制判为通过。
- 取消信号：fake 没有显式接收信号，但 Step 都是 async execute，SDK 会取消 handler 的 task，`asyncio.sleep` 会被中断，符合 python patterns.md 里 cancelling join 的写法。
- 最严重的 Dex 规则问题：没有违规。小缺点是地理编码的输家要等 join Step 被调度执行后才取消，比赢家直接 cancel 多一跳延迟（按分钟计费时会多付一点）。
- rubric 没覆盖到的：provider 放在 `Location` 字段里，而且是 fake 返回的值，不是独立的 Attribute；派车结果拆成 `dispatched_first`/`dispatched_second` 两个 Attribute，按 index 写入，读起来别扭但没有写竞争；三个 provider 全部失败时 `force_fail`（不计分）；controller 用 request_id 哈希检测"同一事件号换了地址"的冲突，做得不错。
- 本次没有失败项，不需要指出哪条 skill 指引能避免失败。如果照 patterns.md "First-win parallel Steps" 让赢家直接 `with_canceling_sibling_steps`，就能省掉取消前多出的那一跳。

rubric_passed/rubric_total: 10/10
