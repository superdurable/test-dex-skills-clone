# 4a1d4679 (Python) 评分笔记

- 整体质量高：每个 gym 一个 GymFlow；成员用每个 canonical card 一个 AttributeMap instance（rubric 认可的等价方案），写入锁加载同一 instance，冲突有限重试后告诉前台重试；签到走 Channel + 单一 consumer Step（文件头注明 inbound event loop），chunk 100，按首 sequence 归档。
- 最严重的 Dex 规则问题：关闭竞态。`AppendCheckIns` 在 `DEPARTURE` 胜出时直接 `graceful_complete`（gymdex/gym_flow.py:139-140），离开请求之后、run 结束之前被 `record_check_in` 返回 True 的签到不会写入日志。应改为 `force_complete_if_channels_empty(..., CHECK_INS)`。
- 规范化：RPC 不改写 card，而是用同一个 `canonical_card` 拒绝非 canonical 输入，key 始终 canonical，算通过。
- 分页在客户端用 sequence 水位 + get_attributes 读指定 instance，页面稳定，不枚举。
- rubric 未覆盖：controller 用 `asyncio.sleep(2)` 等待 consumer，属于演示代码；未使用 Attribute-match 等待。
- 如果遵循 skills：core `patterns.md:377` 已说明 resolution 后立即完成会丢失已接受消息；但 Python skeleton 没有体现这条。

失败原因分类：
- 第 6 项：`skill-gap`。`dex-sdk/references/python/patterns.md:147-149` 的 Inbound event loop Python skeleton 中 `ResolveConversation` 直接 `graceful_complete`，没有 force_complete_if_channels_empty 也没有提示，与 core `patterns.md:377` 矛盾；agent 照该 skeleton 实现，复制了竞态。

8/9
