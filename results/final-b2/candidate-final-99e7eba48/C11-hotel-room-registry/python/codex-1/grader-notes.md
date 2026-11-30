# 3dc06333 (Python) 评分说明

- 整体正确：hex 编码的 Flow ID 无歧义；记录作为初始 Attribute 随 start 原子提交（`flow.md:130`），start 返回即已保存；发卡调用不持锁，结果在短的加锁 Step 中写入并推进 revision；`AwaitRoomChanges` 等待一个永不发布的 Channel 保持 Flow 打开。
- 注册去重：完整详情摘要作 Request ID + ignoreAlreadyStarted + DISALLOW，AlreadyStarted 分支读 `registration_digest` 比较后拒绝，符合 start identity 规则。
- 无 Dex 规则违规。小问题（不计分）：发卡重试耗尽后无失败路由，Flow 会失败关闭，之后房间不能再修改；`change_room` 是整份替换且 `last_cleaned` 由调用方随便给，状态变为干净时不强制清扫时间；`main()` 只演示注册和一次修改，没有演示重复注册、拒绝和屏幕等待（控制器方法都有）。
- rowKey 未配置，hex Flow ID 作为行键，analyst 依靠投影的 `hotel_code`/`room_number` 列查询，可行。
- rubric 遗漏：未要求发卡失败后房间仍可修改；未检查 demo 是否覆盖每个用户动作。
- 无失败项。

10/10
