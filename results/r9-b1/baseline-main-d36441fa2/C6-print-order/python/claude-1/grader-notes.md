# C6-print-order / c8cec9dd 评分说明

- 总体质量高：Join `fork` + `go_to_many` 每张照片一个 `RenderPhoto` 分支，`PackOrder` 用 `for_all_branches` 等全部分支，`end_branch` 每分支只上报一次，结果与参考答案设计一致；compile 与 visualize 都通过。
- 加分点：`RenderPhoto` 设 1 小时 `total_duration`、10 分钟 method/heartbeat timeout；用 `on_execute_failure_proceed_to(RecordRenderFailure)` 在重试耗尽时仍 `end_branch` 一个 failed 结果，保证 Join 能触发、其他照片不被拖住，比 rubric 要求更完整。
- 最严重的 Dex 规则问题：controller 的 `wait_until_packed`（printshop/controller.py:57-66）用 `asyncio.sleep(0.5)` 轮询 `get_attributes`，违反 SKILL.md「Wait with Attribute match, not polling」；文件里已经 import 了 `WaitForAttributeOptions`/`AttributeMatch` 却没用。rubric 第 8 项只要求 Attribute 读取，因此不扣分。
- 次要问题：controller.py:83-84 的 timeout 逻辑自相矛盾（算出 3700 后又传 5），只是 demo 代码 bug；全部照片失败时以 `force_fail` 结束，summary 只在 Attribute 中可读，属合理的业务假设并已在 README 说明。
- rubric 遗漏：没有检查 controller 的等待方式（轮询 vs Attribute match / wait-for-result），也没有检查重试耗尽时的处理路径；本方案在后者上做得好，在前者上有瑕疵。
- 避免失败的 skill 指引：遵循 dex-app-builder SKILL.md 第 207 行（用 Attribute match 等待，不轮询），controller 应改用 `wait_for_attribute` 匹配 `order-status` 为 ready/failed，或用 Client 的 wait-for-result。

rubric_passed/rubric_total: 11/11
