# 1ce488f5 评分笔记

- 整体质量：差。没有采用 inbound event loop。bid 与 close 都是加锁 RPC，直接读改写单个 `auction-state` Attribute。不活跃判断靠墙钟时间戳。Flow 里没有 Channel，也没有 AttributeMap。
- 最严重的 Dex 规则问题：bid RPC 锁住整个状态并读改写（auction.py:85-101），直接违背“并发 bid 不能因他人出价被拒”。controller 用重试掩盖锁冲突（controller.py:30-32）。skills `core/patterns.md:379` 明确说明锁不排队，应改为 publish 到 Channel，由等待 Step 作为唯一写者（`core/patterns.md:353-372`，`python/patterns.md:19`）。
- 其他失败：WaitFor 用 now() 计算 Timer（auction.py:55-58），违反 `core/step.md:28` 的确定性要求。应按 inbound event loop 用 AnyOf 加每轮新建的 Timer。单个 Attribute 存 2000 条，应按 `python/patterns.md:31` 的 sequentially chunked map 分块，并用精确 instance 加载（`core/step.md:183`）。
- rubric 未覆盖：start 时把 history_window_events 改成 10000（controller.py:19），是为了掩盖大状态带来的历史压力；RPC 中的过期判断会让到期后首个 bid 结束拍卖。
- 客观结果：compile pass，visualize pass。
- 8/16
